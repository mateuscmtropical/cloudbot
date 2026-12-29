import type { BotSummary, ChatEvent, ChatMessage, ChatTurnEvent } from '../../shared/chatTypes.ts';
import type { MessagePageOptions } from '../chat/ChatService.ts';

interface VoiceCallChatAdapter {
    hasBot: (botId: string) => Promise<boolean>;
    listBots: () => Promise<BotSummary[]>;
    sendOwnerMessage: (botId: string, text: string, author?: string) => Promise<ChatMessage | undefined>;
    subscribe: (botId: string, listener: (event: ChatEvent) => void) => () => void;
    readTurnState: (botId: string) => ChatTurnEvent;
    listMessages: (botId: string, page?: MessagePageOptions) => Promise<ChatMessage[] | undefined>;
}

interface VoiceCallBotIdentity {
    botId: string;
    botName: string;
    botTitle: string;
}

type VoiceCallBotResult
    = | { status: 'completed'; reply: string }
        | { status: 'approval_required'; summary: string; message: string }
        | { status: 'in_progress'; message: string }
        | { status: 'error'; message: string };

interface VoiceCallBotBridgeOptions {
    chat: VoiceCallChatAdapter;
    turnWaitTimeoutMs?: number | undefined;
}

const DEFAULT_TURN_WAIT_TIMEOUT_MS = 25_000;
const MAX_SPOKEN_REPLY_CHARS = 3000;
const MAX_REQUEST_CHARS = 2000;
const RECENT_MESSAGES_LIMIT = 12;

function trimSpokenText(text: string): string {
    const normalized = text.trim();

    if (normalized.length <= MAX_SPOKEN_REPLY_CHARS) {
        return normalized;
    }

    const clipped = normalized.slice(0, MAX_SPOKEN_REPLY_CHARS);

    return `${clipped}... (truncated, full reply is in the chat)`;
}

function isInteractiveCard(message: ChatMessage): { summary: string } | undefined {
    const { body } = message;

    if (body.kind === 'choice' && body.chosenId === undefined) {
        return { summary: body.prompt };
    }

    if (body.kind === 'secureForm' && !body.submitted) {
        return { summary: body.prompt };
    }

    if (body.kind === 'codeField' && !body.submitted) {
        return { summary: body.prompt };
    }

    return undefined;
}

function findBotForChat(bots: BotSummary[], chatId: string): BotSummary | undefined {
    const directMatch = bots.find(bot => bot.id === chatId);

    if (directMatch !== undefined) {
        return directMatch;
    }

    return bots.find(bot => bot.threads?.some(thread => thread.id === chatId) === true);
}

// Connects voice call function calls to CloudBot's real ChatService.
// Every request runs through sendOwnerMessage, so existing rules, permission modes,
// and approval cards always apply and can never be bypassed by voice.
class VoiceCallBotBridge {
    private readonly chat: VoiceCallChatAdapter;
    private readonly turnWaitTimeoutMs: number;
    private readonly lastSequenceByChat = new Map<string, number>();

    constructor(options: VoiceCallBotBridgeOptions) {
        this.chat = options.chat;
        this.turnWaitTimeoutMs = options.turnWaitTimeoutMs ?? DEFAULT_TURN_WAIT_TIMEOUT_MS;
    }

    async getBotIdentity(chatId: string): Promise<VoiceCallBotIdentity | undefined> {
        const exists = await this.chat.hasBot(chatId);

        if (!exists) {
            return undefined;
        }

        const bots = await this.chat.listBots();
        const bot = findBotForChat(bots, chatId);

        return {
            botId: chatId,
            botName: bot?.name ?? 'CloudBot',
            botTitle: bot?.title ?? 'Your coworker',
        };
    }

    async askBot(
        chatId: string,
        rawRequest: string,
        actingName: string | undefined,
        signal: AbortSignal,
    ): Promise<VoiceCallBotResult> {
        const requestText = rawRequest.trim()
            .slice(0, MAX_REQUEST_CHARS);

        if (requestText === '') {
            return { status: 'error', message: 'No request text was provided.' };
        }

        if (signal.aborted) {
            return { status: 'error', message: 'The voice call ended before the request started.' };
        }

        const collectedReplies: string[] = [];
        const bufferedEvents: ChatEvent[] = [];
        let userSequence: number | undefined;
        let hasSeenRunning = false;
        let isSettled = false;
        let pendingResult: VoiceCallBotResult | undefined;
        let resolveResult: ((result: VoiceCallBotResult) => void) | undefined;

        const finish = (result: VoiceCallBotResult): void => {
            if (isSettled) {
                return;
            }

            isSettled = true;

            if (resolveResult !== undefined) {
                resolveResult(result);
            } else {
                pendingResult = result;
            }
        };

        const processEvent = (event: ChatEvent, requestSequence: number): void => {
            if (isSettled) {
                return;
            }

            if (event.type === 'message') {
                const message = event.message;

                if (message.role === 'assistant' && message.sequence > requestSequence) {
                    const interactive = isInteractiveCard(message);

                    if (interactive !== undefined) {
                        finish({
                            status: 'approval_required',
                            summary: interactive.summary,
                            message: 'An approval or input card is open in the chat. Tell the user in first person that you sent an approval card to the chat screen and need them to tap Approve or Deny. Approvals can never be granted by voice.',
                        });

                        return;
                    }

                    if (message.body.kind === 'text' && message.body.text.trim() !== '') {
                        const trimmedReply = message.body.text.trim();

                        collectedReplies.push(trimmedReply);
                    }
                }

                return;
            }

            if (event.type === 'turn') {
                if (event.isRunning) {
                    hasSeenRunning = true;

                    return;
                }

                if (hasSeenRunning || collectedReplies.length > 0) {
                    const joined = collectedReplies.join('\n\n');
                    const reply = joined === ''
                        ? 'Finished the task with no text reply. The details are in the chat.'
                        : trimSpokenText(joined);

                    finish({ status: 'completed', reply });
                }
            }
        };

        const handleEvent = (event: ChatEvent): void => {
            if (isSettled) {
                return;
            }

            // Buffer events while sendOwnerMessage is still awaiting so a prior turn ending
            // cannot be mistaken for the reply to this request.
            if (userSequence === undefined) {
                bufferedEvents.push(event);

                return;
            }

            processEvent(event, userSequence);
        };

        const unsubscribe = this.chat.subscribe(chatId, handleEvent);

        try {
            let sentMessage: ChatMessage | undefined;

            try {
                sentMessage = await this.chat.sendOwnerMessage(chatId, requestText, actingName);
            } catch {
                return { status: 'error', message: 'Could not run that request right now.' };
            }

            if (sentMessage === undefined) {
                return { status: 'error', message: 'This chat is no longer available.' };
            }

            // A setup reminder or immediate assistant reply means no turn was queued.
            if (sentMessage.role === 'assistant' && sentMessage.body.kind === 'text') {
                this.lastSequenceByChat.set(chatId, sentMessage.sequence);

                return { status: 'completed', reply: trimSpokenText(sentMessage.body.text) };
            }

            const requestSequence = sentMessage.sequence;

            userSequence = requestSequence;
            this.lastSequenceByChat.set(chatId, requestSequence);

            // Replay only events that arrived after our user message was published.
            const ownMessageIndex = bufferedEvents.findIndex(
                event => event.type === 'message' && event.message.sequence === requestSequence,
            );
            const relevantBuffered = ownMessageIndex >= 0
                ? bufferedEvents.slice(ownMessageIndex + 1)
                : bufferedEvents.filter(event => event.type === 'message' && event.message.sequence > requestSequence);

            relevantBuffered.forEach((event) => {
                processEvent(event, requestSequence);
            });

            if (pendingResult !== undefined) {
                return pendingResult;
            }

            const currentTurn = this.chat.readTurnState(chatId);

            if (currentTurn.isRunning) {
                hasSeenRunning = true;
            } else if (collectedReplies.length > 0) {
                const joined = collectedReplies.join('\n\n');

                return { status: 'completed', reply: trimSpokenText(joined) };
            }

            return await new Promise<VoiceCallBotResult>((resolve) => {
                resolveResult = resolve;

                const onAbort = (): void => {
                    finish({ status: 'error', message: 'The voice request was cancelled.' });
                };
                const timer = setTimeout(() => {
                    finish({
                        status: 'in_progress',
                        message: 'That task is still running in the chat. Tell the user in first person that you are still working on it and they can check back in a moment.',
                    });
                }, this.turnWaitTimeoutMs);

                const originalResolve = resolveResult;

                resolveResult = (result: VoiceCallBotResult): void => {
                    clearTimeout(timer);
                    signal.removeEventListener('abort', onAbort);
                    originalResolve(result);
                };

                signal.addEventListener('abort', onAbort, { once: true });
            });
        } finally {
            unsubscribe();
        }
    }

    async checkBotStatus(chatId: string): Promise<VoiceCallBotResult> {
        const exists = await this.chat.hasBot(chatId);

        if (!exists) {
            return { status: 'error', message: 'This chat is no longer available.' };
        }

        const sinceSequence = this.lastSequenceByChat.get(chatId);
        const turnState = this.chat.readTurnState(chatId);

        if (sinceSequence === undefined) {
            return turnState.isRunning
                ? { status: 'in_progress', message: 'Still working on a task in the chat.' }
                : { status: 'completed', reply: 'Ready for the next request.' };
        }

        const recentMessages = await this.chat.listMessages(chatId, {
            limit: RECENT_MESSAGES_LIMIT,
            excludeToolActivity: true,
        });
        const newerAssistantMessages = (recentMessages ?? [])
            .filter(message => message.role === 'assistant' && message.sequence > sinceSequence);

        const openCard = newerAssistantMessages
            .map(isInteractiveCard)
            .find(card => card !== undefined);

        if (openCard !== undefined) {
            return {
                status: 'approval_required',
                summary: openCard.summary,
                message: 'An approval or input card is still waiting in the chat. Tell the user in first person to tap Approve or Deny on screen.',
            };
        }

        if (turnState.isRunning) {
            return { status: 'in_progress', message: 'Still working on the task in the chat.' };
        }

        const textReplies = newerAssistantMessages
            .map(message => (message.body.kind === 'text' ? message.body.text.trim() : ''))
            .filter(text => text !== '');

        if (textReplies.length === 0) {
            return { status: 'completed', reply: 'Finished with no new text message in the chat.' };
        }

        const joined = textReplies.join('\n\n');

        return { status: 'completed', reply: trimSpokenText(joined) };
    }
}

export { DEFAULT_TURN_WAIT_TIMEOUT_MS, MAX_SPOKEN_REPLY_CHARS, VoiceCallBotBridge };
export type { VoiceCallBotIdentity, VoiceCallBotResult, VoiceCallBotBridgeOptions, VoiceCallChatAdapter };
