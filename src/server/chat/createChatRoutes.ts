import { Hono } from 'hono';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { streamSSE } from 'hono/streaming';
import type { SSEStreamingApi } from 'hono/streaming';

import type { ChatEvent, ChatMessage } from '../../shared/chatTypes.ts';
import { MASCOT_BOLTS, MASCOT_COLOR_NAMES, MASCOT_EYES, MASCOT_SHAPES, MASCOT_WEATHERS } from '../../shared/mascot.ts';
import { MAX_FILES_PER_UPLOAD, readMaxUploadBytes } from '../attachments/saveUpload.ts';
import { DEFAULT_MESSAGE_PAGE_LIMIT, EmptyMessageError, MAX_MESSAGE_PAGE_LIMIT, PendingUploadLimitError } from './ChatService.ts';
import type { ChatService, DeleteBotOutcome, MessagePageOptions, SaveMemoryOutcome } from './ChatService.ts';
import type { ActingPerson } from '../access/hubSession.ts';
import { BotDeletingError } from '../bots/BotDeletingError.ts';
import { respondWithStoredFile, setStoredFileHeaders } from '../files/storedFileResponse.ts';
import { SetupAnswerError } from '../setup/SetupConversation.ts';
import type { SetupAction } from '../setup/SetupConversation.ts';

interface ChatErrorResponse {
    error: string;
}

const BOT_NOT_FOUND: ChatErrorResponse = { error: 'No bot has this id.' };
const BOT_DELETING: ChatErrorResponse = { error: 'This bot is being deleted.' };
const INVALID_NAME: ChatErrorResponse = { error: 'Send a name of 1 to 40 characters on one line.' };
const INVALID_MASCOT: ChatErrorResponse = { error: `Send a "color", one of ${MASCOT_COLOR_NAMES.join(', ')}, a "shape", one of ${MASCOT_SHAPES.join(', ')}, "eyes", one of ${MASCOT_EYES.join(', ')}, a "weather", one of ${MASCOT_WEATHERS.join(', ')}, or a "bolt", one of ${MASCOT_BOLTS.join(', ')}.` };
const DELETE_FAILED: ChatErrorResponse = { error: 'Could not delete this bot. Try again.' };
// Each refusal has its own text, so the web app can show the owner why.
const DELETE_REFUSED: Record<Exclude<DeleteBotOutcome, 'deleted' | 'missing'>, ChatErrorResponse> = {
    deleting: { error: 'This bot is already being deleted.' },
    last: { error: 'The last bot cannot be deleted.' },
    setup: { error: 'Finish connecting an AI provider in this bot\'s chat before you delete it.' },
    stopping: { error: 'The bot is still stopping. Try again in a moment.' },
    manager: { error: 'This bot manages a channel. Make another member the manager of that channel first.' },
};
const THREAD_LIMIT: ChatErrorResponse = { error: 'This bot has the most chats it can have. Delete one first.' };
const THREAD_NOT_FOUND: ChatErrorResponse = { error: 'No chat of this bot has this id.' };
const EMPTY_TEXT: ChatErrorResponse = { error: 'Send a non-empty "text" string or attach a file.' };
const INVALID_BEFORE: ChatErrorResponse = { error: '"before" must be a message sequence number, 1 or more.' };
const INVALID_LIMIT: ChatErrorResponse = { error: '"limit" must be a whole number, 1 or more.' };
const NO_FILE: ChatErrorResponse = { error: 'Send the files as multipart form data.' };
const NO_PENDING_UPLOAD: ChatErrorResponse = { error: 'No file waiting for the next message has this id.' };
const NO_SHARED_FILE: ChatErrorResponse = { error: 'No shared file has this message id.' };
const TOO_LARGE: ChatErrorResponse = { error: 'The upload is larger than CLOUDBOT_MAX_UPLOAD_MB.' };
const TOO_MANY_FILES: ChatErrorResponse = { error: `Send at most ${String(MAX_FILES_PER_UPLOAD)} files at once.` };
const INVALID_MEMORY: ChatErrorResponse = { error: 'Send "text" and "expectedText" strings.' };
const MEMORY_SAVE_FAILED: ChatErrorResponse = { error: 'Could not save the memory. Try again.' };
const MEMORY_REFUSED: Record<'changed' | 'tooLong', ChatErrorResponse> = {
    changed: { error: 'The bot changed its memory just now, so this was not saved. Check the memory and try again.' },
    tooLong: { error: 'The memory is larger than 64 KB, so it cannot be saved here.' },
};
const GROUP_ADMIN_ONLY: ChatErrorResponse = { error: 'Only an admin or the owner of this group can add or delete bots.' };
const MAX_SEARCH_LENGTH = 200;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;
// An SSE comment line. Clients ignore it, and it keeps idle proxies from closing the stream.
const HEARTBEAT_FRAME = ': heartbeat\n\n';

interface ChatRoutesOptions {
    heartbeatIntervalMs?: number;
    maxUploadBytes?: number | undefined;
    // The person who acts in a shared group. Elsewhere it gives nothing.
    readActing?: (context: Context) => ActingPerson | undefined;
}

// Only plain digits count. Anything else, including 0, a sign or a decimal, is rejected.

function parsePositiveInteger(rawValue: string): number | undefined {
    if (!/^\d+$/.test(rawValue)) {
        return undefined;
    }

    const parsedNumber = Number(rawValue);

    return Number.isSafeInteger(parsedNumber) && parsedNumber >= 1 ? parsedNumber : undefined;
}

function isErrorResponse(parsedPage: MessagePageOptions | ChatErrorResponse): parsedPage is ChatErrorResponse {
    return 'error' in parsedPage;
}

// A limit above the maximum is capped, not rejected, so a client can ask for "as many as allowed".
function parseMessagePage(beforeText: string | undefined, limitText: string | undefined): MessagePageOptions | ChatErrorResponse {
    const beforeSequence = beforeText === undefined ? undefined : parsePositiveInteger(beforeText);

    if (beforeText !== undefined && beforeSequence === undefined) {
        return INVALID_BEFORE;
    }

    const requestedLimit = limitText === undefined ? DEFAULT_MESSAGE_PAGE_LIMIT : parsePositiveInteger(limitText);

    if (requestedLimit === undefined) {
        return INVALID_LIMIT;
    }

    return {
        limit: Math.min(requestedLimit, MAX_MESSAGE_PAGE_LIMIT),
        beforeSequence,
    };
}

function readText(requestBody: unknown): string | undefined {
    if (typeof requestBody !== 'object' || requestBody === null) {
        return undefined;
    }

    const candidate: unknown = Reflect.get(requestBody, 'text');

    return typeof candidate === 'string' ? candidate : undefined;
}

// Writes are queued in order, so a burst of events reaches the client in the order it was published.
function createEventWriter(stream: SSEStreamingApi): (event: ChatEvent) => void {
    let pendingWrite: Promise<void> = Promise.resolve();

    return (event: ChatEvent) => {
        const eventData = JSON.stringify(event);

        pendingWrite = pendingWrite.then(() => stream.writeSSE({ data: eventData }));
    };
}

// Reads the uploaded files from the form. A body that is not form data has no files.
async function readUploadedFiles(context: Context): Promise<File[]> {
    try {
        const form = await context.req.parseBody({ all: true });
        const values = Object.values(form);
        const entries = values.flat();

        return entries.filter((entry): entry is File => entry instanceof File);
    } catch {
        return [];
    }
}

function createChatRoutes(chatService: ChatService, options: ChatRoutesOptions = {}): Hono {
    const routes = new Hono();
    const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    const maxUploadBytes = options.maxUploadBytes ?? readMaxUploadBytes({});
    const setupActions: SetupAction[] = ['choice', 'code', 'secret'];

    setupActions.forEach((action) => {
        routes.post(`/api/bots/:id/messages/:mid/${action}`, async (context) => {
            const botId = context.req.param('id');
            const messageId = context.req.param('mid');
            const field = action === 'choice' ? 'choiceId' : action === 'secret' ? 'value' : 'code';
            let payload: unknown;

            try {
                payload = await context.req.json();
            } catch {
                return context.json({ error: 'Send a valid JSON body.' }, 400);
            }

            const value: unknown = typeof payload === 'object' && payload !== null ? Reflect.get(payload, field) : undefined;

            if (typeof value !== 'string' || value.trim().length === 0) {
                return context.json({ error: 'Send a non-empty value.' }, 400);
            }

            try {
                const acting = options.readActing?.(context);
                const message = await chatService.answerSetup(botId, messageId, action, value, acting?.role, acting === undefined ? undefined : `${acting.name} (${acting.role})`);

                return context.json(message);
            } catch (error: unknown) {
                if (error instanceof SetupAnswerError) {
                    return context.json({ error: error.message }, 409);
                }

                // Never pass a dependency error to Hono because it may contain submitted input.
                return context.json({ error: 'Could not save this setup answer. Try again.' }, 500);
            }
        });
    });

    routes.get('/api/bots', async (context) => {
        const bots = await chatService.listBots();

        return context.json(bots);
    });

    // The "+" button. The new bot's chat opens with its question about its name and job.
    routes.post('/api/bots', async (context) => {
        if (options.readActing?.(context)?.role === 'member') {
            return context.json(GROUP_ADMIN_ONLY, 403);
        }

        const bot = await chatService.createOwnerBot();

        return context.json(bot, 201);
    });

    // The chats of a bot: its own first, then its side chats.
    routes.get('/api/bots/:id/threads', async (context) => {
        const botId = context.req.param('id');
        const threads = await chatService.listThreads(botId);

        return threads === undefined ? context.json(BOT_NOT_FOUND, 404) : context.json(threads);
    });

    routes.post('/api/bots/:id/threads', async (context) => {
        try {
            const botId = context.req.param('id');
            const thread = await chatService.createThread(botId);

            if (thread === undefined) {
                return context.json(BOT_NOT_FOUND, 404);
            }

            return thread === 'full' ? context.json(THREAD_LIMIT, 409) : context.json(thread, 201);
        } catch (error: unknown) {
            if (error instanceof BotDeletingError) {
                return context.json(BOT_DELETING, 409);
            }

            throw error;
        }
    });

    routes.delete('/api/bots/:id/threads/:threadId', async (context) => {
        const botId = context.req.param('id');
        const threadId = context.req.param('threadId');
        const isRemoved = await chatService.removeThread(botId, threadId);

        return isRemoved ? context.body(null, 204) : context.json(THREAD_NOT_FOUND, 404);
    });

    routes.delete('/api/bots/:id', async (context) => {
        if (options.readActing?.(context)?.role === 'member') {
            return context.json(GROUP_ADMIN_ONLY, 403);
        }

        const botId = context.req.param('id');
        let outcome: DeleteBotOutcome;

        try {
            outcome = await chatService.deleteBot(botId);
        } catch (error: unknown) {
            // The owner sees only the generic message. The log keeps the error for the operator.
            console.error('Deleting a bot failed', error);

            return context.json(DELETE_FAILED, 500);
        }

        if (outcome === 'deleted') {
            return context.json({ deleted: true });
        }

        if (outcome === 'missing') {
            return context.json(BOT_NOT_FOUND, 404);
        }

        return context.json(DELETE_REFUSED[outcome], 409);
    });

    // The owner renames a bot, as the bot can with update_profile.
    routes.put('/api/bots/:id/name', async (context) => {
        const botId = context.req.param('id');
        const payload: unknown = await context.req.json()
            .catch(() => undefined);
        const name = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>).name : undefined;

        if (typeof name !== 'string') {
            return context.json(INVALID_NAME, 400);
        }

        const outcome = await chatService.renameBot(botId, name);

        if (outcome.kind === 'renamed') {
            return context.json(outcome.bot);
        }

        if (outcome.kind === 'missing') {
            return context.json(BOT_NOT_FOUND, 404);
        }

        if (outcome.kind === 'conflict') {
            return context.json({ error: outcome.reason }, 409);
        }

        return context.json(INVALID_NAME, 400);
    });

    // The owner picks the mascot, as the bot can with set_mascot. Each field is optional, and at least one is sent.
    routes.put('/api/bots/:id/mascot', async (context) => {
        const botId = context.req.param('id');
        const payload: unknown = await context.req.json()
            .catch(() => undefined);
        const fields = typeof payload === 'object' && payload !== null ? payload as Record<string, unknown> : {};
        const color = MASCOT_COLOR_NAMES.find(name => name === fields.color);
        const shape = MASCOT_SHAPES.find(name => name === fields.shape);
        const isColorValid = fields.color === undefined || color !== undefined;
        const isShapeValid = fields.shape === undefined || shape !== undefined;
        const eyes = MASCOT_EYES.find(name => name === fields.eyes);
        const isEyesValid = fields.eyes === undefined || eyes !== undefined;
        const weather = MASCOT_WEATHERS.find(name => name === fields.weather);
        const isWeatherValid = fields.weather === undefined || weather !== undefined;
        const bolt = MASCOT_BOLTS.find(name => name === fields.bolt);
        const isBoltValid = fields.bolt === undefined || bolt !== undefined;
        const isEmpty = color === undefined && shape === undefined && eyes === undefined && weather === undefined && bolt === undefined;

        if (!isColorValid || !isShapeValid || !isEyesValid || !isWeatherValid || !isBoltValid || isEmpty) {
            return context.json(INVALID_MASCOT, 400);
        }

        const changes = {
            ...(color === undefined ? {} : { color }),
            ...(shape === undefined ? {} : { shape }),
            ...(eyes === undefined ? {} : { eyes }),
            ...(weather === undefined ? {} : { weather }),
            ...(bolt === undefined ? {} : { bolt }),
        };
        const changedBot = await chatService.changeBotMascot(botId, changes);

        return changedBot === undefined ? context.json(BOT_NOT_FOUND, 404) : context.json(changedBot);
    });

    routes.get('/api/search', async (context) => {
        const text = context.req.query('q') ?? '';
        const searchedText = text.slice(0, MAX_SEARCH_LENGTH);
        const hits = await chatService.searchMessages(searchedText);

        return context.json(hits);
    });

    routes.get('/api/bots/:id/memory', async (context) => {
        const botId = context.req.param('id');
        const memory = await chatService.readBotMemory(botId);

        return memory === undefined ? context.json(BOT_NOT_FOUND, 404) : context.json(memory);
    });

    routes.put('/api/bots/:id/memory', async (context) => {
        const botId = context.req.param('id');
        const payload: unknown = await context.req.json()
            .catch(() => undefined);
        const fields = typeof payload === 'object' && payload !== null ? payload as Record<string, unknown> : {};

        if (typeof fields.text !== 'string' || typeof fields.expectedText !== 'string') {
            return context.json(INVALID_MEMORY, 400);
        }

        let outcome: SaveMemoryOutcome;

        try {
            outcome = await chatService.saveBotMemory(botId, fields.text, fields.expectedText);
        } catch (error: unknown) {
            // The owner sees only the generic message. The log keeps the error for the operator.
            console.error('Saving a memory file failed', error);

            return context.json(MEMORY_SAVE_FAILED, 500);
        }

        if (outcome === 'missing') {
            return context.json(BOT_NOT_FOUND, 404);
        }

        return outcome === 'saved' ? context.json({ saved: true }) : context.json(MEMORY_REFUSED[outcome], 409);
    });

    routes.get('/api/bots/:id/messages', async (context) => {
        const botId = context.req.param('id');
        const beforeText = context.req.query('before');
        const limitText = context.req.query('limit');
        const parsedPage = parseMessagePage(beforeText, limitText);

        if (isErrorResponse(parsedPage)) {
            return context.json(parsedPage, 400);
        }

        const messages = await chatService.listMessages(botId, { ...parsedPage, excludeToolActivity: true });

        if (messages === undefined) {
            return context.json(BOT_NOT_FOUND, 404);
        }

        context.header('Cache-Control', 'no-store');

        return context.json(messages);
    });

    routes.post('/api/bots/:id/messages', async (context) => {
        const botId = context.req.param('id');

        // Invalid JSON counts as a missing text, so it gets the same 400 as an empty body.
        let requestBody: unknown;

        try {
            requestBody = await context.req.json();
        } catch {
            requestBody = undefined;
        }

        const text = readText(requestBody);

        if (text === undefined) {
            return context.json(EMPTY_TEXT, 400);
        }

        // A message sent while the bot is busy is queued, so it is accepted with 201 as well.
        let savedMessage: ChatMessage | undefined;

        const acting = options.readActing?.(context);

        try {
            savedMessage = await chatService.sendOwnerMessage(botId, text, acting?.name);
        } catch (error: unknown) {
            if (error instanceof BotDeletingError) {
                return context.json(BOT_DELETING, 409);
            }

            if (error instanceof EmptyMessageError) {
                return context.json(EMPTY_TEXT, 400);
            }

            throw error;
        }

        if (savedMessage === undefined) {
            return context.json(BOT_NOT_FOUND, 404);
        }

        return context.json(savedMessage, 201);
    });

    const tooLarge = (context: Context): Response => context.json(TOO_LARGE, 413);
    const uploadLimit = bodyLimit({ maxSize: maxUploadBytes, onError: tooLarge });

    routes.post(
        '/api/bots/:id/attachments',
        uploadLimit,
        async (context) => {
            const botId = context.req.param('id');
            const files = await readUploadedFiles(context);

            if (files.length === 0) {
                return context.json(NO_FILE, 400);
            }

            if (files.length > MAX_FILES_PER_UPLOAD) {
                return context.json(TOO_MANY_FILES, 400);
            }

            try {
                const attachments = await chatService.saveUploads(botId, files);

                if (attachments === undefined) {
                    return context.json(BOT_NOT_FOUND, 404);
                }

                return context.json(attachments, 201);
            } catch (error: unknown) {
                if (error instanceof BotDeletingError) {
                    return context.json(BOT_DELETING, 409);
                }

                if (error instanceof PendingUploadLimitError) {
                    return context.json({ error: error.message }, 413);
                }

                throw error;
            }
        },
    );

    routes.get('/api/bots/:id/messages/:mid/file', async (context) => {
        const botId = context.req.param('id');
        const messageId = context.req.param('mid');
        const sharedFile = await chatService.findSharedFile(botId, messageId);

        if (sharedFile === undefined) {
            return context.json(NO_SHARED_FILE, 404);
        }

        const response = await respondWithStoredFile(context, sharedFile);

        return response ?? context.json(NO_SHARED_FILE, 404);
    });

    // An image the owner sent with this message.
    routes.get('/api/bots/:id/messages/:mid/attachments/:fileId', async (context) => {
        const botId = context.req.param('id');
        const messageId = context.req.param('mid');
        const fileId = context.req.param('fileId');
        const sentImage = await chatService.findSentImage(botId, messageId, fileId);

        if (sentImage === undefined) {
            return context.json(NO_SHARED_FILE, 404);
        }

        const response = await respondWithStoredFile(context, sentImage);

        return response ?? context.json(NO_SHARED_FILE, 404);
    });

    // The thumbnail of an image that waits for the next message.
    routes.get('/api/bots/:id/uploads/:uploadId', (context) => {
        const botId = context.req.param('id');
        const uploadId = context.req.param('uploadId');
        const upload = chatService.findPendingImage(botId, uploadId);

        if (upload === undefined) {
            return context.json(NO_PENDING_UPLOAD, 404);
        }

        setStoredFileHeaders(context, upload);

        const bytes = new Uint8Array(upload.bytes);

        return context.body(bytes);
    });

    routes.get('/api/bots/:id/uploads', async (context) => {
        const botId = context.req.param('id');
        const uploads = await chatService.listPendingUploads(botId);

        if (uploads === undefined) {
            return context.json(BOT_NOT_FOUND, 404);
        }

        return context.json(uploads);
    });

    routes.delete('/api/bots/:id/uploads/:uploadId', async (context) => {
        const botId = context.req.param('id');
        const uploadId = context.req.param('uploadId');
        const isRemoved = await chatService.removePendingUpload(botId, uploadId);

        if (isRemoved === undefined) {
            return context.json(BOT_NOT_FOUND, 404);
        }

        if (!isRemoved) {
            return context.json(NO_PENDING_UPLOAD, 404);
        }

        return context.body(null, 204);
    });

    // Ends the reply. With ?scope=all it ends the background work of the turn too.
    routes.post('/api/bots/:id/stop', async (context) => {
        const botId = context.req.param('id');
        const endsBackgroundWork = context.req.query('scope') === 'all';
        const stopResult = await chatService.stopTurn(botId, endsBackgroundWork);

        if (stopResult === undefined) {
            return context.json(BOT_NOT_FOUND, 404);
        }

        return context.body(null, 204);
    });

    // Stops one running subagent or background task without ending the main turn or other tasks.
    routes.post('/api/bots/:id/tasks/:taskId/stop', async (context) => {
        const botId = context.req.param('id');
        const taskId = context.req.param('taskId');
        const stopResult = await chatService.stopTask(botId, taskId);

        if (stopResult === undefined) {
            return context.json(BOT_NOT_FOUND, 404);
        }

        if (!stopResult) {
            return context.json({ error: 'No running task has this id.' }, 404);
        }

        return context.body(null, 204);
    });

    // One stream with the messages of every bot, so the bot list can mark an unread chat and show its newest message.
    routes.get('/api/events', (context) => {
        if (context.req.method === 'HEAD') {
            return context.body(null, 200);
        }

        const requestSignal = context.req.raw.signal;

        return streamSSE(context, async (stream) => {
            if (requestSignal.aborted) {
                return;
            }

            const writeEvent = createEventWriter(stream);
            const unsubscribe = chatService.subscribeToAllBots((event) => {
                if (event.type === 'message' || event.type === 'botDeleted' || event.type === 'channel') {
                    writeEvent(event);
                }
            });

            // Flush headers at once so EventSource fires open immediately instead of waiting for the first heartbeat.
            void stream.write(HEARTBEAT_FRAME);

            const heartbeatTimer = setInterval(() => {
                void stream.write(HEARTBEAT_FRAME);
            }, heartbeatIntervalMs);

            await new Promise<void>((resolve) => {
                let isCleanedUp = false;
                const cleanup = (): void => {
                    if (isCleanedUp) {
                        return;
                    }

                    isCleanedUp = true;
                    clearInterval(heartbeatTimer);
                    unsubscribe();
                    resolve();
                };

                stream.onAbort(cleanup);
                requestSignal.addEventListener('abort', cleanup, { once: true });
            });
        });
    });

    routes.get('/api/bots/:id/events', async (context) => {
        const botId = context.req.param('id');
        const isBotFound = await chatService.hasBot(botId);

        if (!isBotFound) {
            return context.json(BOT_NOT_FOUND, 404);
        }

        // Hono sends HEAD through the GET handler, so HEAD must stop here or it opens a stream nothing closes.
        if (context.req.method === 'HEAD') {
            return context.body(null, 200);
        }

        const requestSignal = context.req.raw.signal;

        return streamSSE(context, async (stream) => {
            // The client may have left while hasBot was pending, so there is nothing to subscribe for.
            if (requestSignal.aborted) {
                return;
            }

            const writeEvent = createEventWriter(stream);
            const initialEvent: ChatEvent = chatService.readTurnState(botId);

            writeEvent(initialEvent);

            const unsubscribe = chatService.subscribe(botId, writeEvent);
            // Proxies close an idle connection, so a comment line keeps it open.
            const heartbeatTimer = setInterval(() => {
                void stream.write(HEARTBEAT_FRAME);
            }, heartbeatIntervalMs);

            // The handler must stay open until the client leaves, or the stream closes.
            await new Promise<void>((resolve) => {
                let isCleanedUp = false;
                const cleanup = (): void => {
                    if (isCleanedUp) {
                        return;
                    }

                    isCleanedUp = true;
                    clearInterval(heartbeatTimer);
                    unsubscribe();
                    resolve();
                };

                stream.onAbort(cleanup);
                requestSignal.addEventListener('abort', cleanup, { once: true });
            });
        });
    });

    return routes;
}

// Why a delete did not happen, in the words the web app shows.
function describeDeleteRefusal(outcome: Exclude<DeleteBotOutcome, 'deleted'>): string {
    return outcome === 'missing' ? BOT_NOT_FOUND.error : DELETE_REFUSED[outcome].error;
}

export { createChatRoutes, describeDeleteRefusal, readUploadedFiles };
export type { ChatRoutesOptions };
