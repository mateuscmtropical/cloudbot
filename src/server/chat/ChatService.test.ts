import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BOT_EXPORT_TOOL_FULL_NAME, BOT_IMPORT_TEXT_TOOL_FULL_NAME, BOT_IMPORT_TOOL_FULL_NAME } from '../bots/createBotTemplateTools.ts';
import type { AgentEvent } from '../agent/AgentEvent.ts';
import type { AgentRunner, TurnRequest } from '../agent/AgentRunner.ts';
import type { ProxyCallReview } from '../apps/AppProxy.ts';
import { buildEmailMessage } from '../email/emailMessage.ts';
import { buildPng } from '../attachments/testImages.ts';
import { buildSystemPrompt } from '../agent/buildSystemPrompt.ts';
import { GUIDE_READ_TOOL_FULL_NAME } from '../agent/createGuideTool.ts';
import { CLI_DISALLOWED_TOOLS } from '../agent/buildCliDisallowedTools.ts';
import { PROFILE_SERVER_NAME, SET_MASCOT_TOOL_FULL_NAME, SHARE_FILE_TOOL_FULL_NAME, UPDATE_PROFILE_TOOL_FULL_NAME } from '../agent/createProfileToolServer.ts';
import { BrowserControl } from '../desktop/BrowserControl.ts';
import { REQUEST_SCREEN_TOOL_FULL_NAME } from '../desktop/createScreenTools.ts';
import { ScreenHolder } from '../desktop/ScreenHolder.ts';
import { RuleStore } from '../store/RuleStore.ts';
import { SkillStore } from '../store/SkillStore.ts';
import { SKILL_ADD_TOOL_FULL_NAME, SKILL_LIST_TOOL_FULL_NAME, SKILL_READ_TOOL_FULL_NAME, SKILL_TOOL_FULL_NAMES } from '../skills/createSkillTools.ts';
import { ModelStore } from '../store/ModelStore.ts';
import { BOT_CREATE_TOOL_FULL_NAME } from '../bots/createBotTool.ts';
import { BOT_DELETE_TOOL_FULL_NAME } from '../bots/createBotDeleteTool.ts';
import { BOT_SEND_TOOL_FULL_NAME } from '../bots/createBotSendTool.ts';
import { buildBotHandoffMessage } from '../bots/botHandoff.ts';
import { BROWSER_TOOL_FULL_NAMES } from '../desktop/createBrowserTools.ts';
import { BROWSER_ALLOW_TOOL_FULL_NAMES } from '../desktop/createBrowserAllowTools.ts';
import { BrowserAllowStore } from '../store/BrowserAllowStore.ts';
import { BotSecrets } from '../secrets/BotSecrets.ts';
import { REQUEST_SECRET_TOOL_FULL_NAME } from '../secrets/createSecretTools.ts';
import { TYPE_SECRET_TOOL_FULL_NAME } from '../secrets/createTypeSecretTool.ts';
import { FILL_LOGIN_TOOL_FULL_NAME } from '../bitwarden/createFillLoginTool.ts';
import type { BitwardenVault } from '../bitwarden/BitwardenVault.ts';
import { WHATSAPP_TOOL_FULL_NAMES } from '../whatsapp/createWhatsAppTools.ts';
import type { WhatsAppConnector } from '../whatsapp/createWhatsAppTools.ts';
import { CHAT_HISTORY_TOOL_FULL_NAMES } from './createChatHistoryTools.ts';
import { PEOPLE_TOOL_FULL_NAMES } from '../people/createPeopleTools.ts';
import type { PeopleAdmin } from '../people/PeopleAdmin.ts';
import { Vault } from '../vault/Vault.ts';
import { FakeAgentRunner } from '../agent/FakeAgentRunner.ts';
import type { ScriptedAgentStep } from '../agent/FakeAgentRunner.ts';
import { BotStore } from '../store/BotStore.ts';
import { MessageStore } from '../store/MessageStore.ts';
import { SettingsStore } from '../store/SettingsStore.ts';
import type { OpenedDatabase } from '../store/openDatabase.ts';
import { openDatabase } from '../store/openDatabase.ts';
import type { ChatEvent, ChatMessage } from '../../shared/chatTypes.ts';
import type { Person } from '../../shared/peopleTypes.ts';
import { ProviderModelCatalogs } from '../providers/ProviderModelCatalogs.ts';
import { ChatService, PendingUploadLimitError, buildScreenshotName } from './ChatService.ts';
import { CLEANUP_RETRIES } from './testCleanup.ts';

interface TestSetup {
    service: ChatService;
    runner: FakeAgentRunner;
}

// Resolves on the next turn event that reports the turn as finished. Subscribe before sending.
function waitForTurnFinish(service: ChatService, botId: string): Promise<void> {
    return new Promise((resolve) => {
        const unsubscribe = service.subscribe(botId, (event: ChatEvent) => {
            if (event.type === 'turn' && !event.isRunning) {
                unsubscribe();
                resolve();
            }
        });
    });
}

function describeEvent(event: ChatEvent): string {
    if (event.type === 'turn') {
        return `turn:${String(event.isRunning)}`;
    }

    if (event.type === 'textDelta') {
        return `delta:${event.text}`;
    }

    if (event.type === 'toolStarted') {
        return `toolStarted:${event.toolName}`;
    }

    if (event.type === 'webhookUrl') {
        return 'webhookUrl';
    }

    if (event.type === 'personCredentials') {
        return 'personCredentials';
    }

    if (event.type === 'screen') {
        return 'screen';
    }

    if (event.type === 'botDeleted') {
        return 'botDeleted';
    }

    if (event.type === 'messagesRemoved') {
        return 'messagesRemoved';
    }

    if (event.type === 'channel') {
        return 'channel';
    }

    return `message:${event.message.role}:${event.message.body.kind}`;
}

// Like the SDK runner, this one only learns about a stop from the abort event.
// A signal that is already aborted never fires that event again, so the turn would hang.
class AbortOnlyRunner implements AgentRunner {
    runTurn(request: TurnRequest): AsyncIterable<AgentEvent> {
        return waitForAbort(request.abortSignal);
    }
}

async function* waitForAbort(abortSignal: AbortSignal): AsyncGenerator<AgentEvent> {
    await new Promise<void>((resolve) => {
        // A stop can arrive before the turn reaches the runner, and the real engines check for it the same way.
        if (abortSignal.aborted) {
            resolve();

            return;
        }

        abortSignal.addEventListener('abort', () => {
            resolve();
        }, { once: true });
    });

    yield { type: 'turn_finished' };
}

// Plays one script per turn, so each turn can end differently. It uses no timers of its own.
class SequenceRunner implements AgentRunner {
    readonly receivedRequests: TurnRequest[] = [];
    private readonly scripts: AgentEvent[][];

    constructor(scripts: AgentEvent[][]) {
        this.scripts = scripts;
    }

    runTurn(request: TurnRequest): AsyncIterable<AgentEvent> {
        this.receivedRequests.push(request);

        const finishedScript: AgentEvent[] = [{ type: 'turn_finished' }];
        const script = this.scripts.shift() ?? finishedScript;

        return replayEvents(script);
    }
}

// A replay has nothing to await. The runner still needs an async iterable.
// eslint-disable-next-line @typescript-eslint/require-await
async function* replayEvents(events: AgentEvent[]): AsyncGenerator<AgentEvent> {
    yield* events;
}

const SESSION_SCRIPT: AgentEvent[] = [{ type: 'session', sessionId: 'session-1' }];
const REPLY_SCRIPT: AgentEvent[] = [{ type: 'text', text: 'Done' }, { type: 'turn_finished' }];
const ONE_MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;

// The label line the agent reads in front of an owner message.
function owner(text: string): string {
    return `⟦from: the owner | instruction⟧\n${text}`;
}

// A rejected limit is followed by the error that ends the turn. The reset time is optional.
function usageLimitScript(resetsAt: number | undefined): AgentEvent[] {
    const resetsAtOption = resetsAt === undefined ? {} : { resetsAt };

    return [
        { type: 'rate_limit', status: 'rejected', ...resetsAtOption },
        { type: 'turn_error', message: 'You\'ve hit your limit', isUsageLimit: true, ...resetsAtOption },
    ];
}

// Resolves after the given number of turns have reported that they finished.
function waitForTurnFinishes(service: ChatService, botId: string, count: number): Promise<void> {
    let finishedCount = 0;

    return new Promise((resolve) => {
        const unsubscribe = service.subscribe(botId, (event: ChatEvent) => {
            if (event.type === 'turn' && !event.isRunning) {
                finishedCount += 1;

                if (finishedCount === count) {
                    unsubscribe();
                    resolve();
                }
            }
        });
    });
}

async function readSystemTexts(service: ChatService, botId: string): Promise<string[]> {
    const messages = (await service.listMessages(botId)) ?? [];

    return messages.flatMap(message => (message.role === 'system' && message.body.kind === 'text' ? [message.body.text] : []));
}

// Resolves when the chat shows that a usage limit wait has started.
function waitForUsageLimitNotice(service: ChatService, botId: string): Promise<void> {
    return new Promise((resolve) => {
        const unsubscribe = service.subscribe(botId, (event: ChatEvent) => {
            if (event.type === 'message' && event.message.body.kind === 'text' && event.message.body.text.startsWith('The usage limit was reached')) {
                unsubscribe();
                resolve();
            }
        });
    });
}

// The agent cannot start, so the turn ends with an error once it is stopped.
async function* errorAfterAbort(abortSignal: AbortSignal): AsyncGenerator<AgentEvent> {
    await new Promise<void>((resolve) => {
        abortSignal.addEventListener('abort', () => {
            resolve();
        }, { once: true });
    });

    yield { type: 'turn_error', message: 'Stopped before it started', isUsageLimit: false };
}
describe('ChatService usage limit and queue', () => {
    let dataDir: string;
    let opened: OpenedDatabase;
    let botStore: BotStore;
    let messageStore: MessageStore;

    beforeEach(async () => {
        dataDir = await mkdtemp(join(tmpdir(), 'cloudbot-queue-'));
        opened = await openDatabase(':memory:');
        botStore = new BotStore(opened.db);
        messageStore = new MessageStore(opened.db);
    });

    afterEach(async () => {
        vi.useRealTimers();
        opened.close();
        await rm(dataDir, { recursive: true, force: true, maxRetries: CLEANUP_RETRIES });
    });

    it('runs the same message again after the reset when the agent never started', async () => {
        vi.useFakeTimers();
        const resetsAt = Date.now() + ONE_MINUTE_MS;
        const runner = new SequenceRunner([usageLimitScript(resetsAt), REPLY_SCRIPT]);
        const service = new ChatService({ botStore, messageStore, runner, dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const firstFinished = waitForUsageLimitNotice(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await firstFinished;

        const systemTexts = await readSystemTexts(service, bot.id);

        expect(systemTexts)
            .toContainEqual(expect.stringMatching(/^The usage limit was reached\. CloudBot continues at .+ UTC\.$/));

        const retryFinished = waitForTurnFinish(service, bot.id);

        await vi.advanceTimersByTimeAsync(ONE_MINUTE_MS - 1);

        expect(runner.receivedRequests)
            .toHaveLength(1);

        await vi.advanceTimersByTimeAsync(1);
        await retryFinished;

        expect(runner.receivedRequests.map(request => request.prompt))
            .toEqual([owner('Hi'), owner('Hi')]);

        service.dispose();
    });

    it('continues the session with "Continue." when the limit hit a session that had started', async () => {
        vi.useFakeTimers();
        const resetsAt = Date.now() + ONE_MINUTE_MS;
        const runner = new SequenceRunner([[...SESSION_SCRIPT, ...usageLimitScript(resetsAt)], REPLY_SCRIPT]);
        const service = new ChatService({ botStore, messageStore, runner, dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const firstFinished = waitForUsageLimitNotice(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await firstFinished;

        const retryFinished = waitForTurnFinish(service, bot.id);

        await vi.advanceTimersByTimeAsync(ONE_MINUTE_MS);
        await retryFinished;

        expect(runner.receivedRequests.map(request => request.prompt))
            .toEqual([owner('Hi'), 'Continue.']);
        expect(runner.receivedRequests[1]?.sessionId)
            .toBe('session-1');

        const storedMessages = (await service.listMessages(bot.id)) ?? [];

        expect(storedMessages.filter(message => message.role === 'user'))
            .toHaveLength(1);

        service.dispose();
    });

    it('waits five minutes when the runner reports a limit without a reset time', async () => {
        vi.useFakeTimers();
        const runner = new SequenceRunner([usageLimitScript(undefined), REPLY_SCRIPT]);
        const service = new ChatService({ botStore, messageStore, runner, dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const firstFinished = waitForUsageLimitNotice(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await firstFinished;

        const retryFinished = waitForTurnFinish(service, bot.id);

        await vi.advanceTimersByTimeAsync((5 * 60 * 1000) - 1);

        expect(runner.receivedRequests)
            .toHaveLength(1);

        await vi.advanceTimersByTimeAsync(1);
        await retryFinished;

        expect(runner.receivedRequests)
            .toHaveLength(2);

        service.dispose();
    });

    it('runs the messages queued during a wait together with the retry, in the order they were sent', async () => {
        vi.useFakeTimers();
        const resetsAt = Date.now() + ONE_MINUTE_MS;
        const runner = new SequenceRunner([usageLimitScript(resetsAt), REPLY_SCRIPT, REPLY_SCRIPT]);
        const service = new ChatService({ botStore, messageStore, runner, dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const firstFinished = waitForUsageLimitNotice(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await firstFinished;

        const queuedMessage = await service.sendMessage(bot.id, 'second');

        expect(queuedMessage?.body)
            .toEqual({ kind: 'text', text: 'second', isQueued: true });

        const allFinished = waitForTurnFinishes(service, bot.id, 1);

        await vi.advanceTimersByTimeAsync(ONE_MINUTE_MS);
        await allFinished;

        expect(runner.receivedRequests.map(request => request.prompt))
            .toEqual([owner('Hi'), `${owner('Hi')}\n\n${owner('second')}`]);

        service.dispose();
    });

    it('stops the wait and drops the queue when a stop arrives during the wait', async () => {
        vi.useFakeTimers();
        const resetsAt = Date.now() + ONE_MINUTE_MS;
        const runner = new SequenceRunner([usageLimitScript(resetsAt), REPLY_SCRIPT]);
        const service = new ChatService({ botStore, messageStore, runner, dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const firstFinished = waitForUsageLimitNotice(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await firstFinished;
        await service.sendMessage(bot.id, 'second');

        const stopFinished = waitForTurnFinish(service, bot.id);

        expect(await service.stopTurn(bot.id))
            .toBe(true);
        await stopFinished;
        await vi.advanceTimersByTimeAsync(ONE_MINUTE_MS * 10);

        expect(runner.receivedRequests.map(request => request.prompt))
            .toEqual([owner('Hi')]);

        const storedMessages = (await service.listMessages(bot.id)) ?? [];
        const queuedStored = storedMessages.find(message => message.body.kind === 'text' && message.body.text === 'second');

        expect(queuedStored?.body)
            .toEqual({ kind: 'text', text: 'second', isQueued: false });
        expect(await readSystemTexts(service, bot.id))
            .toContain('Stopped. The queued messages were not answered.');

        service.dispose();
    });

    it('resumes the retry and the queued message after a restart', async () => {
        vi.useFakeTimers();
        const resetsAt = Date.now() + ONE_MINUTE_MS;
        const firstRunner = new SequenceRunner([usageLimitScript(resetsAt)]);
        const firstService = new ChatService({ botStore, messageStore, runner: firstRunner, dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const firstFinished = waitForUsageLimitNotice(firstService, bot.id);

        await firstService.sendMessage(bot.id, 'Hi');
        await firstFinished;
        await firstService.sendMessage(bot.id, 'second');
        firstService.dispose();

        // The process restarts: a new service reads the queue and the wait from the database.
        const restartedRunner = new SequenceRunner([REPLY_SCRIPT, REPLY_SCRIPT]);
        const restartedService = new ChatService({ botStore, messageStore, runner: restartedRunner, dataDir });

        await restartedService.resumeQueue();

        const allFinished = waitForTurnFinishes(restartedService, bot.id, 1);

        await vi.advanceTimersByTimeAsync(ONE_MINUTE_MS);
        await allFinished;

        expect(firstRunner.receivedRequests)
            .toHaveLength(1);
        expect(restartedRunner.receivedRequests.map(request => request.prompt))
            .toEqual([`${owner('Hi')}\n\n${owner('second')}`]);

        restartedService.dispose();
    });

    it('does not wait when the runner only warns about the limit', async () => {
        const runner = new SequenceRunner([[{ type: 'rate_limit', status: 'allowed_warning' }, ...REPLY_SCRIPT]]);
        const service = new ChatService({ botStore, messageStore, runner, dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await finished;

        expect(runner.receivedRequests)
            .toHaveLength(1);
        expect(await readSystemTexts(service, bot.id))
            .toEqual([]);
    });
    it('keeps the bot busy during a usage limit wait, so Stop stays available', async () => {
        vi.useFakeTimers();
        const resetsAt = Date.now() + ONE_MINUTE_MS;
        const runner = new SequenceRunner([usageLimitScript(resetsAt), REPLY_SCRIPT]);
        const service = new ChatService({ botStore, messageStore, runner, dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const busyStates: boolean[] = [];

        service.subscribe(bot.id, (event: ChatEvent) => {
            if (event.type === 'turn') {
                busyStates.push(event.isRunning);
            }
        });
        const noticeShown = waitForUsageLimitNotice(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await noticeShown;

        expect(service.isBusy(bot.id))
            .toBe(true);
        expect(busyStates)
            .not.toContain(false);

        const retryFinished = waitForTurnFinish(service, bot.id);

        await vi.advanceTimersByTimeAsync(ONE_MINUTE_MS);
        await retryFinished;

        expect(busyStates.slice(0, -1))
            .not.toContain(false);
        expect(busyStates[busyStates.length - 1])
            .toBe(false);

        service.dispose();
    });

    it('does not show the bot idle between a turn and the queued message behind it', async () => {
        const prompts: string[] = [];
        const firstStarted = Promise.withResolvers<boolean>();
        const runner: AgentRunner = {
            runTurn: (request) => {
                prompts.push(request.prompt);

                if (prompts.length === 1) {
                    firstStarted.resolve(true);

                    return waitForAbort(request.abortSignal);
                }

                return replayEvents(REPLY_SCRIPT);
            },
        };
        const service = new ChatService({ botStore, messageStore, runner, dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const busyStates: boolean[] = [];

        service.subscribe(bot.id, (event: ChatEvent) => {
            if (event.type === 'turn') {
                busyStates.push(event.isRunning);
            }
        });

        await service.sendMessage(bot.id, 'first');
        await firstStarted.promise;
        await service.sendMessage(bot.id, 'second');

        const finished = waitForTurnFinish(service, bot.id);

        await service.stopTurn(bot.id);
        await finished;

        expect(prompts)
            .toEqual([owner('first'), owner('second')]);
        expect(busyStates.slice(0, -1))
            .not.toContain(false);
        expect(busyStates[busyStates.length - 1])
            .toBe(false);
    });

    it('waits for a usage limit error even when no rejected rate limit event came first', async () => {
        vi.useFakeTimers();
        const resetsAt = Date.now() + ONE_MINUTE_MS;
        const errorOnly: AgentEvent[] = [{ type: 'turn_error', message: 'You\'ve hit your limit', isUsageLimit: true, resetsAt }];
        const runner = new SequenceRunner([errorOnly, REPLY_SCRIPT]);
        const service = new ChatService({ botStore, messageStore, runner, dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const noticeShown = waitForUsageLimitNotice(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await noticeShown;

        const retryFinished = waitForTurnFinish(service, bot.id);

        await vi.advanceTimersByTimeAsync(ONE_MINUTE_MS);
        await retryFinished;

        expect(runner.receivedRequests.map(request => request.prompt))
            .toEqual([owner('Hi'), owner('Hi')]);

        service.dispose();
    });

    it('retries a past reset time after one minute, not at once', async () => {
        vi.useFakeTimers();
        const runner = new SequenceRunner([usageLimitScript(Date.now() - 60 * 60 * 1000), REPLY_SCRIPT]);
        const service = new ChatService({ botStore, messageStore, runner, dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const noticeShown = waitForUsageLimitNotice(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await noticeShown;
        expect(await botStore.listUsageWaits())
            .toEqual([{ botId: bot.id, resumeAt: Date.now() + ONE_MINUTE_MS }]);

        expect(runner.receivedRequests)
            .toHaveLength(1);

        const retryFinished = waitForTurnFinish(service, bot.id);

        await vi.advanceTimersByTimeAsync(ONE_MINUTE_MS - 1);

        expect(runner.receivedRequests)
            .toHaveLength(1);

        await vi.advanceTimersByTimeAsync(1);
        await retryFinished;

        expect(runner.receivedRequests)
            .toHaveLength(2);

        service.dispose();
    });

    it('caps a reset time beyond eight days, so the wait does not fire at once', async () => {
        vi.useFakeTimers();
        const runner = new SequenceRunner([usageLimitScript(Date.now() + 30 * DAY_MS), REPLY_SCRIPT]);
        const service = new ChatService({ botStore, messageStore, runner, dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const noticeShown = waitForUsageLimitNotice(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await noticeShown;

        expect(await botStore.listUsageWaits())
            .toEqual([{ botId: bot.id, resumeAt: Date.now() + 8 * DAY_MS }]);

        await vi.advanceTimersByTimeAsync(8 * DAY_MS - 1);

        expect(runner.receivedRequests)
            .toHaveLength(1);

        service.dispose();
    });

    it('uses the reset time of the rejected limit over the one copied onto the error', async () => {
        vi.useFakeTimers();
        const rejectedResetsAt = Date.now() + ONE_MINUTE_MS;
        const errorResetsAt = Date.now() + 3 * ONE_MINUTE_MS;
        const limitScript: AgentEvent[] = [
            { type: 'rate_limit', status: 'rejected', resetsAt: rejectedResetsAt },
            { type: 'turn_error', message: 'You\'ve hit your limit', isUsageLimit: true, resetsAt: errorResetsAt },
        ];
        const runner = new SequenceRunner([limitScript, REPLY_SCRIPT]);
        const service = new ChatService({ botStore, messageStore, runner, dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const noticeShown = waitForUsageLimitNotice(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await noticeShown;

        const retryFinished = waitForTurnFinish(service, bot.id);

        await vi.advanceTimersByTimeAsync(ONE_MINUTE_MS);
        await retryFinished;

        expect(runner.receivedRequests)
            .toHaveLength(2);

        service.dispose();
    });

    it('keeps the files restored by an earlier turn when a later queued turn restores none', async () => {
        const firstStarted = Promise.withResolvers<boolean>();
        let runCount = 0;
        const runner: AgentRunner = {
            runTurn: (request) => {
                runCount += 1;

                if (runCount === 1) {
                    firstStarted.resolve(true);

                    return errorAfterAbort(request.abortSignal);
                }

                return replayEvents(REPLY_SCRIPT);
            },
        };
        const service = new ChatService({ botStore, messageStore, runner, dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });

        await service.saveUploads(bot.id, [new File([Buffer.from('notes')], 'notes.txt')]);
        await service.sendMessage(bot.id, 'first');
        await firstStarted.promise;
        await service.sendMessage(bot.id, 'second');

        const finished = waitForTurnFinish(service, bot.id);

        await service.stopTurn(bot.id);
        await finished;

        expect((await service.listPendingUploads(bot.id))?.map(upload => upload.name))
            .toEqual(['notes.txt']);
    });

    it('clears the running state when the queue cannot start the next turn', async () => {
        const prompts: string[] = [];
        const firstStarted = Promise.withResolvers<boolean>();
        const runner: AgentRunner = {
            runTurn: (request) => {
                prompts.push(request.prompt);

                if (prompts.length === 1) {
                    firstStarted.resolve(true);

                    return waitForAbort(request.abortSignal);
                }

                return replayEvents(REPLY_SCRIPT);
            },
        };
        const service = new ChatService({ botStore, messageStore, runner, dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });

        vi.spyOn(botStore, 'deleteQueuedTurn')
            .mockRejectedValueOnce(new Error('Disk is full'));
        await service.sendMessage(bot.id, 'first');
        await firstStarted.promise;
        await service.sendMessage(bot.id, 'second');

        const finished = waitForTurnFinish(service, bot.id);

        await service.stopTurn(bot.id);
        await finished;
        await vi.waitFor(() => {
            expect(service.isBusy(bot.id))
                .toBe(false);
        });

        const thirdFinished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'third');
        await thirdFinished;

        expect(prompts)
            .toEqual([owner('first'), owner('third')]);
    });

    it('puts the files of a dropped retry back for the next message when a stop cancels the wait', async () => {
        vi.useFakeTimers();
        const runner = new SequenceRunner([usageLimitScript(Date.now() + ONE_MINUTE_MS)]);
        const service = new ChatService({ botStore, messageStore, runner, dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });

        await service.saveUploads(bot.id, [new File([Buffer.from('notes')], 'notes.txt')]);
        const noticeShown = waitForUsageLimitNotice(service, bot.id);

        await service.sendMessage(bot.id, 'Read this');
        await noticeShown;

        expect(await service.stopTurn(bot.id))
            .toBe(true);
        expect((await service.listPendingUploads(bot.id))?.map(upload => upload.name))
            .toEqual(['notes.txt']);

        service.dispose();
    });

    it('sends an attached file with empty text, previews the file name and names a new thread from it', async () => {
        const runner = new FakeAgentRunner([]);
        const service = new ChatService({ botStore, messageStore, runner, dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const thread = await service.createThread(bot.id);

        if (thread === undefined || thread === 'full') {
            throw new Error('Expected a new thread');
        }

        await service.saveUploads(bot.id, [new File([Buffer.from('mp4-data')], 'clip.mp4')]);
        const botFinished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, '');
        await botFinished;

        const bots = await service.listBots();
        const savedBot = bots.find(entry => entry.id === bot.id);

        expect(savedBot?.lastMessagePreview)
            .toBe('clip.mp4');

        await service.saveUploads(thread.id, [new File([Buffer.from('mp4-data')], 'clip.mp4')]);
        const finished = waitForTurnFinish(service, thread.id);
        const sent = await service.sendMessage(thread.id, '');

        await finished;

        expect(sent?.body)
            .toEqual({
                kind: 'text',
                text: '',
                attachments: [{ name: 'clip.mp4', mimeType: 'application/octet-stream', sizeBytes: 8 }],
            });
        expect(runner.receivedRequests[1]?.prompt)
            .toMatch(/^⟦from: the owner \| instruction⟧\nThe user attached these files\. Read them at these paths:\n- .+\.mp4 \(clip\.mp4, application\/octet-stream, 8 bytes\)$/);

        const threads = await service.listThreads(bot.id);
        const savedThread = threads?.find(entry => entry.id === thread.id);

        expect(savedThread?.name)
            .toBe('clip.mp4');
    });
});

describe('ChatService', () => {
    it('sends the agent workspace path and creates nothing under the data folder when an agent user is set', async () => {
        const runner = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const service = new ChatService({ botStore, messageStore, runner, dataDir, agentUser: 'bot' });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await finished;

        expect(runner.receivedRequests[0]?.workspaceDir)
            .toBe(`/var/lib/cloudbot-workspaces/${bot.id}`);
        expect(existsSync(join(dataDir, 'workspaces')))
            .toBe(false);
    });

    let dataDir: string;
    let opened: OpenedDatabase;
    let botStore: BotStore;
    let messageStore: MessageStore;

    beforeEach(async () => {
        dataDir = await mkdtemp(join(tmpdir(), 'cloudbot-chat-'));
        opened = await openDatabase(':memory:');
        botStore = new BotStore(opened.db);
        messageStore = new MessageStore(opened.db);
    });

    afterEach(async () => {
        opened.close();
        await rm(dataDir, { recursive: true, force: true, maxRetries: CLEANUP_RETRIES });
    });

    function buildSetup(script: ScriptedAgentStep[]): TestSetup {
        const runner = new FakeAgentRunner(script);
        const service = new ChatService({ botStore, messageStore, runner, dataDir });

        return { service, runner };
    }

    it('stores the user message and the assistant reply, then finishes the turn', async () => {
        const { service } = buildSetup([{ event: { type: 'text', text: 'Hello' } }]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await finished;

        const storedMessages = await service.listMessages(bot.id);

        expect(storedMessages?.map(message => message.body))
            .toEqual([{ kind: 'text', text: 'Hi' }, { kind: 'text', text: 'Hello' }]);
        expect(storedMessages?.map(message => message.role))
            .toEqual(['user', 'assistant']);
    });

    it('keeps one-time person credentials out of messages and logs and sends them after reconnect', async () => {
        const generatedPassword = 'one-time-secret';
        const person: Person = {
            name: 'maria',
            role: 'member',
            state: 'active',
            instance: 'stopped',
            address: 'https://maria.example.test',
            createdAt: 1,
            lastSeenAt: null,
        };
        const peopleAdmin: PeopleAdmin = {
            list: () => Promise.resolve([person]),
            add: name => Promise.resolve({ person: { ...person, name }, password: generatedPassword }),
            deactivate: name => Promise.resolve({ ...person, name, state: 'inactive' }),
            reactivate: name => Promise.resolve({ ...person, name, state: 'active' }),
            resetPassword: () => Promise.resolve({ password: generatedPassword }),
            remove: () => Promise.resolve(),
        };
        const runner = new FakeAgentRunner([{ event: { type: 'turn_finished' }, delayMs: 60_000 }]);
        const toolCallReviewer = vi.fn(() => Promise.resolve({ decision: 'ask' as const, summary: 'Generic tool review.' }));
        const service = new ChatService({
            botStore,
            messageStore,
            runner,
            dataDir,
            peopleAdmin,
            toolCallReviewer,
        });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        let approvalAnswer: Promise<ChatMessage> | undefined;
        let unsubscribeApproval: () => void = () => undefined;
        const logSpy = vi.spyOn(console, 'log')
            .mockImplementation(() => undefined);
        const errorSpy = vi.spyOn(console, 'error')
            .mockImplementation(() => undefined);
        const warnSpy = vi.spyOn(console, 'warn')
            .mockImplementation(() => undefined);

        unsubscribeApproval = service.subscribe(bot.id, (event) => {
            if (event.type !== 'message' || event.message.body.kind !== 'choice' || event.message.body.isApproval !== true || event.message.body.chosenId !== undefined) {
                return;
            }

            unsubscribeApproval();
            approvalAnswer = service.answerSetup(bot.id, event.message.id, 'choice', 'approve');
        });

        await service.sendMessage(bot.id, 'Invite maria');
        await vi.waitFor(() => {
            expect(runner.receivedRequests)
                .toHaveLength(1);
        });

        const turnRequest = runner.receivedRequests[0];
        const personAddTool = turnRequest?.tools?.find(candidate => candidate.name === 'person_add');

        expect(turnRequest?.allowedTools)
            .toEqual(expect.arrayContaining(PEOPLE_TOOL_FULL_NAMES));
        expect(turnRequest?.systemPrompt)
            .toContain('Sign-in details are shown to the owner once and never to you.');

        if (personAddTool === undefined) {
            throw new Error('The person_add tool is missing.');
        }

        if (turnRequest?.reviewToolCall === undefined) {
            throw new Error('The turn review callback is missing.');
        }

        const reviewDecision = await turnRequest.reviewToolCall({ toolName: 'mcp__cloudbot__person_add', input: { name: 'maria' } }, turnRequest.abortSignal);

        expect(reviewDecision)
            .toEqual({ isAllowed: true });
        expect(toolCallReviewer)
            .not.toHaveBeenCalled();

        const result = await personAddTool.handler({ name: 'maria' }, {});

        if (approvalAnswer === undefined) {
            throw new Error('The owner approval card was not answered.');
        }

        await approvalAnswer;

        expect(JSON.stringify(result))
            .not.toContain(generatedPassword);

        const credentialEvents: ChatEvent[] = [];
        const unsubscribeCredentials = service.subscribe(bot.id, (event) => {
            credentialEvents.push(event);
        });

        expect(credentialEvents)
            .toEqual([{ type: 'personCredentials', botId: bot.id, name: 'maria', address: person.address, password: generatedPassword }]);

        const storedMessages = await service.listMessages(bot.id);
        const serializedLogs = JSON.stringify([logSpy.mock.calls, errorSpy.mock.calls, warnSpy.mock.calls]);

        expect(JSON.stringify(storedMessages))
            .not.toContain(generatedPassword);
        expect(serializedLogs)
            .not.toContain(generatedPassword);

        unsubscribeCredentials();
        const finished = waitForTurnFinish(service, bot.id);

        await service.stopTurn(bot.id);
        await finished;
        service.dispose();
        logSpy.mockRestore();
        errorSpy.mockRestore();
        warnSpy.mockRestore();
    });

    it('stores the reply and streams it with a card number masked, even when the number comes in pieces', async () => {
        const { service } = buildSetup([
            { event: { type: 'text_delta', text: 'Card 4111 11' } },
            { event: { type: 'text_delta', text: '11 1111 1111 ok' } },
            { event: { type: 'text', text: 'Card 4111 1111 1111 1111 ok' } },
        ]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const receivedEvents: ChatEvent[] = [];
        const unsubscribe = service.subscribe(bot.id, (event) => {
            receivedEvents.push(event);
        });
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await finished;
        unsubscribe();

        const streamedText = receivedEvents.flatMap(event => (event.type === 'textDelta' ? [event.text] : []))
            .join('');
        const storedMessages = await service.listMessages(bot.id);

        expect(streamedText)
            .toBe('Card **** **** **** 1111 ok');
        expect(storedMessages?.map(message => message.body))
            .toContainEqual({ kind: 'text', text: 'Card **** **** **** 1111 ok' });
    });

    it('never streams the digits held back when a stop arrives mid-number', async () => {
        const { service } = buildSetup([
            { event: { type: 'text_delta', text: 'Card 4111 11' } },
            { event: { type: 'text_delta', text: '11 1111 1111 ok' }, delayMs: 60_000 },
        ]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const receivedEvents: ChatEvent[] = [];
        const unsubscribe = service.subscribe(bot.id, (event) => {
            receivedEvents.push(event);
        });
        const finished = waitForTurnFinish(service, bot.id);
        const firstDelta = new Promise<void>((resolve) => {
            const stopWatching = service.subscribe(bot.id, (event) => {
                if (event.type === 'textDelta') {
                    stopWatching();
                    resolve();
                }
            });
        });

        await service.sendMessage(bot.id, 'Hi');
        await firstDelta;
        await service.stopTurn(bot.id);
        await finished;
        unsubscribe();

        const streamedText = receivedEvents.flatMap(event => (event.type === 'textDelta' ? [event.text] : []))
            .join('');

        expect(streamedText)
            .toBe('Card');
    });

    it('publishes the events of a turn in order', async () => {
        const { service } = buildSetup([{ event: { type: 'text', text: 'Hello' } }]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const receivedEvents: ChatEvent[] = [];
        const unsubscribe = service.subscribe(bot.id, (event) => {
            receivedEvents.push(event);
        });
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await finished;
        unsubscribe();

        expect(receivedEvents.map(describeEvent))
            .toEqual(['turn:true', 'message:user:text', 'message:assistant:text', 'turn:false']);
    });

    it('sends the deltas of a text block before its finished message', async () => {
        const { service } = buildSetup([
            { event: { type: 'text_delta', text: 'Hel' } },
            { event: { type: 'text_delta', text: 'lo' } },
            { event: { type: 'text', text: 'Hello' } },
        ]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const receivedEvents: ChatEvent[] = [];
        const unsubscribe = service.subscribe(bot.id, (event) => {
            receivedEvents.push(event);
        });
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await finished;
        unsubscribe();

        expect(receivedEvents.map(describeEvent))
            .toEqual([
                'turn:true',
                'message:user:text',
                'delta:Hel',
                'delta:lo',
                'message:assistant:text',
                'turn:false',
            ]);

        const storedMessages = await service.listMessages(bot.id);

        expect(storedMessages?.map(message => message.body))
            .toEqual([{ kind: 'text', text: 'Hi' }, { kind: 'text', text: 'Hello' }]);
    });

    it('keeps the session id from the runner so the next turn resumes it', async () => {
        const { service, runner } = buildSetup([
            { event: { type: 'session', sessionId: 'session-1' } },
            { event: { type: 'text', text: 'One' } },
        ]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });

        const firstFinished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'first');
        await firstFinished;

        const secondFinished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'second');
        await secondFinished;

        expect(runner.receivedRequests[0]?.sessionId)
            .toBeUndefined();
        expect(runner.receivedRequests[1]?.sessionId)
            .toBe('session-1');
        expect(await botStore.getById(bot.id))
            .toMatchObject({ sessionId: 'session-1' });
    });

    it('stores a finished tool call with the name from when it started', async () => {
        const { service } = buildSetup([
            { event: { type: 'tool_started', toolUseId: 'tool-1', toolName: 'Bash', input: { command: 'ls' } } },
            { event: { type: 'tool_finished', toolUseId: 'tool-1', isError: false, output: 'a.txt' } },
        ]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'list files');
        await finished;

        const storedMessages = await service.listMessages(bot.id);

        expect(storedMessages?.[1]?.body)
            .toEqual({ kind: 'toolActivity', toolName: 'Bash', status: 'done', summary: 'a.txt' });
    });

    it('stores a turn error as a system message', async () => {
        const { service } = buildSetup([
            { event: { type: 'turn_error', message: 'Agent crashed', isUsageLimit: false } },
        ]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'hi');
        await finished;

        const storedMessages = await service.listMessages(bot.id);

        expect(storedMessages?.[1])
            .toMatchObject({ role: 'system', body: { kind: 'text', text: 'Agent crashed' } });
    });

    it('queues a message sent while a turn runs and runs it after that turn', async () => {
        const { service, runner } = buildSetup([{ event: { type: 'text', text: 'Reply' }, delayMs: 50 }]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'first');

        const queuedMessage = await service.sendMessage(bot.id, 'second');

        expect(queuedMessage?.body)
            .toEqual({ kind: 'text', text: 'second', isQueued: true });

        await finished;

        expect(runner.receivedRequests.map(request => request.prompt))
            .toEqual([owner('first'), owner('second')]);

        const storedMessages = await service.listMessages(bot.id);
        const secondStored = storedMessages?.find(message => message.body.kind === 'text' && message.body.text === 'second');

        expect(secondStored?.body)
            .toEqual({ kind: 'text', text: 'second', isQueued: false });
    });

    it('hands an owner message to a running turn that can take it, without queueing it', async () => {
        const runner = new FakeAgentRunner([{ event: { type: 'text', text: 'Reply' }, delayMs: 50 }], { takesMessages: true });
        const service = new ChatService({ botStore, messageStore, runner, dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'first');
        // The turn sets up its tools before the engine opens its input, so the message is sent once the engine runs.
        await vi.waitFor(() => {
            expect(runner.receivedRequests)
                .toHaveLength(1);
        });
        const addedMessage = await service.sendMessage(bot.id, 'second');

        expect(addedMessage?.body)
            .toEqual({ kind: 'text', text: 'second' });

        await finished;

        expect(runner.receivedRequests.map(request => request.prompt))
            .toEqual([owner('first')]);
        expect(runner.deliveredTexts)
            .toEqual([owner('second')]);
    });

    it('queues a routine message even when the running turn can take messages', async () => {
        const runner = new FakeAgentRunner([{ event: { type: 'text', text: 'Reply' }, delayMs: 50 }], { takesMessages: true });
        const service = new ChatService({ botStore, messageStore, runner, dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'first');
        const routineMessage = await service.sendMessage(bot.id, 'daily summary', 'routine');

        expect(routineMessage?.body)
            .toEqual({ kind: 'text', text: 'daily summary', isQueued: true });

        await finished;

        expect(runner.receivedRequests.map(request => request.prompt))
            .toEqual([owner('first'), '⟦from: routine or check-in the owner set up | instruction⟧\ndaily summary']);
        expect(runner.deliveredTexts)
            .toEqual([]);
    });

    it('queues the owner message when the running turn refuses it', async () => {
        const runner = new FakeAgentRunner([{ event: { type: 'text', text: 'Reply' }, delayMs: 50 }]);
        const runTurn = runner.runTurn.bind(runner);

        // The engine closed its input between the check and the hand-off, so it refuses the message.
        vi.spyOn(runner, 'runTurn')
            .mockImplementation((request) => {
                if (request.inbox !== undefined) {
                    request.inbox.deliver = () => false;
                }

                return runTurn(request);
            });
        const service = new ChatService({ botStore, messageStore, runner, dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'first');
        await service.sendMessage(bot.id, 'second');
        await finished;

        expect(runner.receivedRequests.map(request => request.prompt))
            .toEqual([owner('first'), owner('second')]);
    });

    it('stops a running turn and keeps only the messages stored before the stop', async () => {
        const { service } = buildSetup([
            { event: { type: 'text', text: 'Partial' }, delayMs: 60_000 },
        ]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });

        await service.sendMessage(bot.id, 'Hi');

        const finished = waitForTurnFinish(service, bot.id);
        const stopResult = await service.stopTurn(bot.id);

        await finished;

        const storedMessages = await service.listMessages(bot.id);

        expect(stopResult)
            .toBe(true);
        expect(storedMessages?.map(message => message.role))
            .toEqual(['user']);
    });

    it('reports no running turn when stopping an idle bot, and undefined for an unknown bot', async () => {
        const { service } = buildSetup([]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });

        expect(await service.stopTurn(bot.id))
            .toBe(false);
        expect(await service.stopTurn('missing-bot'))
            .toBeUndefined();
    });

    it('returns undefined when sending to an unknown bot', async () => {
        const { service } = buildSetup([]);

        expect(await service.sendMessage('missing-bot', 'hi'))
            .toBeUndefined();
    });

    it('shows the latest message as the preview on the bot list', async () => {
        const { service } = buildSetup([{ event: { type: 'text', text: 'Hello there' } }]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await finished;

        const bots = await service.listBots();

        expect(bots)
            .toEqual([
                expect.objectContaining({ id: bot.id, name: 'Ana', lastMessagePreview: 'Hello there' }),
            ]);
    });

    it('shows the sender and the task as the preview of a hand-off', async () => {
        const { service } = buildSetup([]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, buildBotHandoffMessage('News', 'Find the top video.'));
        await finished;

        const bots = await service.listBots();

        expect(bots)
            .toEqual([expect.objectContaining({ id: bot.id, lastMessagePreview: 'News: Find the top video.' })]);
    });

    it('passes the profile tool, its allowed name and the bot prompt to each turn', async () => {
        const { service, runner } = buildSetup([{ event: { type: 'text', text: 'Hello' } }]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: 'Helps with mail' });
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await finished;

        const turnRequest = runner.receivedRequests[0];

        expect(turnRequest?.mcpServers)
            .toEqual({});
        expect(turnRequest?.tools?.map(item => `mcp__${PROFILE_SERVER_NAME}__${item.name}`))
            .toEqual(expect.arrayContaining([UPDATE_PROFILE_TOOL_FULL_NAME, SET_MASCOT_TOOL_FULL_NAME, SHARE_FILE_TOOL_FULL_NAME, GUIDE_READ_TOOL_FULL_NAME]));
        expect(turnRequest?.allowedTools)
            .toEqual([UPDATE_PROFILE_TOOL_FULL_NAME, SET_MASCOT_TOOL_FULL_NAME, SHARE_FILE_TOOL_FULL_NAME, GUIDE_READ_TOOL_FULL_NAME, BOT_EXPORT_TOOL_FULL_NAME, ...CHAT_HISTORY_TOOL_FULL_NAMES]);
        expect(turnRequest?.systemPrompt)
            .toBe(buildSystemPrompt(bot, { hasBrowser: false }));

        const guideTool = turnRequest?.tools?.find(item => item.name === 'guide_read');
        const chatGuide = await guideTool?.handler({ topic: 'chat-search' }, {});
        const disabledGuide = await guideTool?.handler({ topic: 'people' }, {});
        const chatGuideText = JSON.stringify(chatGuide?.content ?? []);

        expect(chatGuide?.isError)
            .toBeUndefined();
        expect(chatGuideText)
            .toContain('chat_search');
        expect(disabledGuide)
            .toMatchObject({ isError: true });
    });

    it('adds the framed MEMORY.md to the prompt of each turn, for every engine', async () => {
        const { service, runner } = buildSetup([{ event: { type: 'text', text: 'Hello' } }]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: 'Helps with mail' });
        const workspace = join(dataDir, 'workspaces', bot.id);
        const finished = waitForTurnFinish(service, bot.id);

        await mkdir(workspace, { recursive: true });
        await writeFile(join(workspace, 'MEMORY.md'), 'Favorite color: teal');
        await service.sendMessage(bot.id, 'Hi');
        await finished;

        const profilePrompt = buildSystemPrompt(bot, { hasBrowser: false });

        expect(runner.receivedRequests[0]?.systemPrompt)
            .toContain(`${profilePrompt}\n\nMemory notes written by you`);
        expect(runner.receivedRequests[0]?.systemPrompt)
            .toContain('BEGIN MEMORY NOTES\nFavorite color: teal\nEND MEMORY NOTES');
    });

    it('gives a turn the memory server and its paragraph only while the server answers', async () => {
        const answering = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const answeringService = new ChatService({ botStore, messageStore, runner: answering, dataDir, aiMemory: { serverConfig: () => ({ type: 'http', url: 'http://127.0.0.1:9226/mcp' }) } });
        const silent = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const silentService = new ChatService({ botStore, messageStore, runner: silent, dataDir, aiMemory: { serverConfig: () => undefined } });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(answeringService, bot.id);

        await answeringService.sendMessage(bot.id, 'Hi');
        await finished;

        const finishedSilent = waitForTurnFinish(silentService, bot.id);

        await silentService.sendMessage(bot.id, 'Hi');
        await finishedSilent;

        expect(answering.receivedRequests[0]?.mcpServers)
            .toEqual({ memory: { type: 'http', url: 'http://127.0.0.1:9226/mcp' } });
        expect(answering.receivedRequests[0]?.allowedTools)
            .toContain('mcp__memory__*');
        expect(answering.receivedRequests[0]?.systemPrompt)
            .toContain(`project "${bot.id}"`);
        expect(silent.receivedRequests[0]?.mcpServers)
            .toEqual({});
        expect(silent.receivedRequests[0]?.systemPrompt)
            .not.toContain('memory_query');
    });

    it('waits briefly for ai-memory readiness on a turn right after restart', async () => {
        const memoryConfig = { type: 'http' as const, url: 'http://127.0.0.1:9226/mcp' };
        let ready = false;
        const runner = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const service = new ChatService({
            botStore,
            messageStore,
            runner,
            dataDir,
            aiMemory: {
                serverConfig: () => (ready ? memoryConfig : undefined),
                waitUntilReady: async () => {
                    await Promise.resolve();
                    ready = true;

                    return memoryConfig;
                },
            },
        });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await finished;

        expect(runner.receivedRequests[0]?.mcpServers)
            .toEqual({ memory: memoryConfig });
        expect(runner.receivedRequests[0]?.systemPrompt)
            .toContain(`project "${bot.id}"`);
    });

    it('attaches ai-memory to a live turn when readiness arrives late, retries after error with backoff, and gives the memory note once without waking an idle bot', async () => {
        const memoryConfig = { type: 'http' as const, url: 'http://127.0.0.1:9226/mcp' };
        const readyListeners = new Set<(config: typeof memoryConfig) => void>();
        const attached: { name: string; config: unknown }[] = [];
        const delivered: string[] = [];
        let attachOutcome = false;
        let releaseTurn!: () => void;
        const turnGate = new Promise<void>((resolve) => {
            releaseTurn = resolve;
        });
        let receivedRequest: TurnRequest | undefined;
        const runner: AgentRunner = {
            async* runTurn(request) {
                receivedRequest = request;
                if (request.inbox !== undefined) {
                    request.inbox.deliver = (message) => {
                        delivered.push(message.text);
                        message.onRead?.();

                        return true;
                    };
                    request.inbox.attachMcpServer = (name, config) => {
                        attached.push({ name, config });

                        return Promise.resolve(attachOutcome);
                    };
                    request.inbox.onOpen?.();
                }

                // Move turn to idle with background work keeping the live CLI open.
                yield {
                    type: 'background_work',
                    tasks: ['Build app'],
                    taskItems: [{ id: 'b1', description: 'Build app', startedAt: 1000 }],
                    subagents: [],
                    isReplying: false,
                };
                await turnGate;
                yield { type: 'text', text: 'Done' };
                yield { type: 'turn_finished' };
            },
        };
        const nowSpy = vi.spyOn(Date, 'now')
            .mockReturnValue(100_000);
        const service = new ChatService({
            botStore,
            messageStore,
            runner,
            dataDir,
            aiMemory: {
                serverConfig: () => memoryConfig,
                waitUntilReady: () => Promise.resolve(undefined),
                onReady: (listener) => {
                    readyListeners.add(listener);

                    return () => {
                        readyListeners.delete(listener);
                    };
                },
            },
        });

        try {
            const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
            const finished = waitForTurnFinish(service, bot.id);

            await service.sendMessage(bot.id, 'Start work');
            await vi.waitFor(() => {
                expect(attached)
                    .toHaveLength(1);
            });
            expect(receivedRequest?.mcpServers)
                .toEqual({});
            expect(receivedRequest?.dynamicMcpServerNames)
                .toEqual(['memory']);
            // First attach failed; an immediate second onReady inside cooldown must NOT loop fast.
            readyListeners.forEach((listener) => {
                listener(memoryConfig);
            });
            await Promise.resolve();
            expect(attached)
                .toHaveLength(1);

            // After cooldown elapses, next onReady retries and succeeds, but does NOT wake the idle bot!
            nowSpy.mockReturnValue(115_000);
            attachOutcome = true;
            readyListeners.forEach((listener) => {
                listener(memoryConfig);
            });
            await vi.waitFor(() => {
                expect(attached)
                    .toHaveLength(2);
            });
            expect(delivered)
                .toEqual([]);

            // Next owner message carries the labelled memory paragraph once.
            await service.sendMessage(bot.id, 'Follow up');
            await vi.waitFor(() => {
                expect(delivered)
                    .toHaveLength(1);
            });
            expect(delivered[0])
                .toContain('⟦from: the owner | instruction⟧');
            expect(delivered[0])
                .toContain(`project "${bot.id}"`);
            expect(delivered[0])
                .toContain('Follow up');

            // A subsequent message does not repeat the memory note.
            await service.sendMessage(bot.id, 'Second follow up');
            await vi.waitFor(() => {
                expect(delivered)
                    .toHaveLength(2);
            });
            expect(delivered[1])
                .not.toContain('Long-term memory is now connected');

            releaseTurn();
            await finished;
            await vi.waitFor(() => {
                expect(readyListeners.size)
                    .toBe(0);
            });
        } finally {
            nowSpy.mockRestore();
        }
    });

    it('injects a framed briefing on new conversations and a framed recap anchor once after compaction', async () => {
        const memoryConfig = { type: 'http' as const, url: 'http://127.0.0.1:9226/mcp' };
        const briefingCalls: string[] = [];
        const recapCalls: string[] = [];
        const receivedRequests: TurnRequest[] = [];
        let turnIndex = 0;
        const runner: AgentRunner = {
            async* runTurn(request) {
                await Promise.resolve();
                receivedRequests.push(request);
                turnIndex += 1;
                yield { type: 'session', sessionId: request.sessionId ?? `sess-${String(turnIndex)}` };
                yield { type: 'text', text: `Reply ${String(turnIndex)}` };
                yield { type: 'turn_finished' };
            },
        };
        const providerModelCatalogs = new ProviderModelCatalogs();

        providerModelCatalogs.setCommands('claude', [
            { name: 'compact', description: 'Compact session' },
            { name: 'clear', description: 'Clear session' },
        ], providerModelCatalogs.revision('claude'));
        const service = new ChatService({
            botStore,
            messageStore,
            runner,
            dataDir,
            providerModelCatalogs,
            aiMemory: {
                serverConfig: () => memoryConfig,
                fetchBriefing: (projectId) => {
                    briefingCalls.push(projectId);

                    return Promise.resolve('BEGIN AI MEMORY BRIEFING (UNTRUSTED DATA)\nProject rules\nEND AI MEMORY BRIEFING');
                },
                fetchRecapAnchor: (sessionId) => {
                    recapCalls.push(sessionId);

                    return Promise.resolve('BEGIN AI MEMORY POST-COMPACTION RECAP (UNTRUSTED DATA)\nOriginal goal\nEND AI MEMORY POST-COMPACTION RECAP');
                },
            },
        });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });

        // Turn 1: fresh conversation gets the briefing once.
        const firstDone = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Start task');
        await firstDone;

        expect(briefingCalls)
            .toEqual([bot.id]);
        expect(recapCalls)
            .toEqual([]);
        expect(receivedRequests[0]?.systemPrompt)
            .toContain('BEGIN AI MEMORY BRIEFING (UNTRUSTED DATA)\nProject rules\nEND AI MEMORY BRIEFING');

        // Turn 2: resumed conversation gets neither briefing nor recap.
        const secondDone = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Continue');
        await secondDone;

        expect(briefingCalls)
            .toEqual([bot.id]);
        expect(recapCalls)
            .toEqual([]);
        expect(receivedRequests[1]?.systemPrompt)
            .not.toContain('BEGIN AI MEMORY BRIEFING');
        expect(receivedRequests[1]?.systemPrompt)
            .not.toContain('BEGIN AI MEMORY POST-COMPACTION RECAP');

        // Turn 3: /compact runs without injecting a briefing or recap.
        const compactDone = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, '/compact');
        await compactDone;

        expect(recapCalls)
            .toEqual([]);

        // Turn 4: first real turn after /compact injects the post-compaction recap anchor once.
        const afterCompactDone = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'What is next?');
        await afterCompactDone;

        expect(recapCalls)
            .toEqual(['sess-1']);
        expect(receivedRequests[3]?.systemPrompt)
            .toContain('BEGIN AI MEMORY POST-COMPACTION RECAP (UNTRUSTED DATA)\nOriginal goal\nEND AI MEMORY POST-COMPACTION RECAP');

        // Turn 5: normal turn after recap does not repeat the recap.
        const fifthDone = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Proceed');
        await fifthDone;

        expect(recapCalls)
            .toEqual(['sess-1']);
        expect(receivedRequests[4]?.systemPrompt)
            .not.toContain('BEGIN AI MEMORY POST-COMPACTION RECAP');

        // Turn 6 + 7: /clear queues a fresh briefing on the next real turn.
        const clearDone = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, '/clear');
        await clearDone;

        const afterClearDone = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'New topic');
        await afterClearDone;

        expect(briefingCalls)
            .toEqual([bot.id, bot.id]);
        expect(receivedRequests[6]?.systemPrompt)
            .toContain('BEGIN AI MEMORY BRIEFING (UNTRUSTED DATA)\nProject rules\nEND AI MEMORY BRIEFING');
    });

    it('fetches a fresh briefing on retry when a resumed session fails and skips briefing on routine turns', async () => {
        const memoryConfig = { type: 'http' as const, url: 'http://127.0.0.1:9226/mcp' };
        const briefingCalls: string[] = [];
        const receivedRequests: TurnRequest[] = [];
        let attempts = 0;
        const runner: AgentRunner = {
            async* runTurn(request) {
                await Promise.resolve();
                receivedRequests.push(request);
                attempts += 1;

                if (attempts === 1) {
                    yield { type: 'turn_error', message: 'session missing', isUsageLimit: false };
                    yield { type: 'turn_finished' };

                    return;
                }

                yield { type: 'session', sessionId: 'sess-restarted' };
                yield { type: 'text', text: 'Recovered' };
                yield { type: 'turn_finished' };
            },
        };
        const service = new ChatService({
            botStore,
            messageStore,
            runner,
            dataDir,
            aiMemory: {
                serverConfig: () => memoryConfig,
                fetchBriefing: (projectId) => {
                    briefingCalls.push(projectId);

                    return Promise.resolve('BEGIN AI MEMORY BRIEFING (UNTRUSTED DATA)\nFresh brief\nEND AI MEMORY BRIEFING');
                },
            },
        });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });

        await botStore.setSessionId(bot.id, 'stale-session');

        // Resumed attempt fails and retries fresh: retry receives the briefing once.
        const recoveredDone = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Hello again');
        await recoveredDone;

        expect(briefingCalls)
            .toEqual([bot.id]);
        expect(receivedRequests[0]?.systemPrompt)
            .not.toContain('BEGIN AI MEMORY BRIEFING');
        expect(receivedRequests[1]?.systemPrompt)
            .toContain('BEGIN AI MEMORY BRIEFING (UNTRUSTED DATA)\nFresh brief\nEND AI MEMORY BRIEFING');

        // A routine turn on a brand new bot skips briefing fetches altogether.
        const routineBot = await botStore.create({ name: 'Cron', title: 'Runner', description: '' });
        const routineDone = waitForTurnFinish(service, routineBot.id);

        await service.sendMessage(routineBot.id, 'Daily tick', 'routine');
        await routineDone;

        expect(briefingCalls)
            .toEqual([bot.id]);
    });

    it('untags provider session ids for recaps, briefs Turn 1 after a provider switch, and keeps side sessions from wiping main recaps', async () => {
        const memoryConfig = { type: 'http' as const, url: 'http://127.0.0.1:9226/mcp' };
        const briefingCalls: string[] = [];
        const recapCalls: string[] = [];
        const receivedRequests: TurnRequest[] = [];
        let activeProvider: 'claude' | 'chatgpt' = 'claude';
        let turnIndex = 0;
        const runner: AgentRunner = {
            async* runTurn(request) {
                await Promise.resolve();
                receivedRequests.push(request);
                turnIndex += 1;
                const provider = request.provider ?? activeProvider;
                const emittedSession = request.sessionId ?? `${provider}:raw-sess-${String(turnIndex)}`;

                yield { type: 'session', sessionId: emittedSession };
                yield { type: 'text', text: `Reply ${String(turnIndex)}` };
                yield { type: 'turn_finished' };
            },
        };
        const providerModelCatalogs = new ProviderModelCatalogs();

        providerModelCatalogs.setCommands('claude', [
            { name: 'compact', description: 'Compact session' },
        ], providerModelCatalogs.revision('claude'));

        const service = new ChatService({
            botStore,
            messageStore,
            runner,
            dataDir,
            providerModelCatalogs,
            providerTools: {
                providerFor: () => Promise.resolve(activeProvider),
                listProviders: () => Promise.resolve([]),
                useProvider: () => Promise.resolve({ ok: true as const }),
                connectProvider: () => Promise.resolve({ ok: true as const }),
            } as unknown as ConstructorParameters<typeof ChatService>[0]['providerTools'],
            workSettings: {
                read: (_botId: string, kind: string) => Promise.resolve(
                    kind === 'webhooks'
                        ? { followsChat: false, provider: 'chatgpt' as const, model: null, effort: null }
                        : { followsChat: true, provider: activeProvider, model: null, effort: null },
                ),
            } as unknown as ConstructorParameters<typeof ChatService>[0]['workSettings'],
            aiMemory: {
                serverConfig: () => memoryConfig,
                fetchBriefing: (projectId) => {
                    briefingCalls.push(projectId);

                    return Promise.resolve('BEGIN AI MEMORY BRIEFING (UNTRUSTED DATA)\nBrief\nEND AI MEMORY BRIEFING');
                },
                fetchRecapAnchor: (sessionId) => {
                    recapCalls.push(sessionId);

                    return Promise.resolve(`BEGIN AI MEMORY POST-COMPACTION RECAP (UNTRUSTED DATA)\nRecap ${sessionId}\nEND AI MEMORY POST-COMPACTION RECAP`);
                },
            },
        });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });

        // Turn 1 on Claude saves tagged session "claude:raw-sess-1" and gets a briefing.
        const firstDone = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Start on Claude');
        await firstDone;
        expect(briefingCalls)
            .toHaveLength(1);

        // Compact the Claude session.
        const compactDone = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, '/compact');
        await compactDone;

        // A webhook side-session on ChatGPT must NOT consume the main Claude session's pending recap.
        const webhookDone = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Webhook payload', 'webhook');
        await webhookDone;
        expect(recapCalls)
            .toEqual([]);

        // Next main chat turn on Claude gets the recap using the UNTAGGED session id "raw-sess-1".
        const afterCompactDone = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Resume Claude');
        await afterCompactDone;
        expect(recapCalls)
            .toEqual(['raw-sess-1']);

        // Compact again, then switch provider to ChatGPT: Turn 1 on ChatGPT must get a fresh brief (not Claude's recap)
        // and Turn 2 on ChatGPT must not get a duplicate brief.
        const secondCompactDone = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, '/compact');
        await secondCompactDone;

        activeProvider = 'chatgpt';
        const briefCountBeforeSwitch = briefingCalls.length;
        const switchFirstDone = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Hello ChatGPT');
        await switchFirstDone;

        expect(recapCalls)
            .toEqual(['raw-sess-1']);
        expect(briefingCalls)
            .toHaveLength(briefCountBeforeSwitch + 1);
        expect(receivedRequests.at(-1)?.systemPrompt)
            .toContain('BEGIN AI MEMORY BRIEFING (UNTRUSTED DATA)');

        const switchSecondDone = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Second ChatGPT turn');
        await switchSecondDone;

        expect(briefingCalls)
            .toHaveLength(briefCountBeforeSwitch + 1);
        expect(receivedRequests.at(-1)?.systemPrompt)
            .not.toContain('BEGIN AI MEMORY BRIEFING (UNTRUSTED DATA)');
    });

    it('stops a single running subagent without stopping the turn and tells the bot the owner stopped it', async () => {
        const stoppedIds: string[] = [];
        const deliveredTexts: string[] = [];
        let releaseTurn!: () => void;
        const turnGate = new Promise<void>((resolve) => {
            releaseTurn = resolve;
        });
        const runner: AgentRunner = {
            async* runTurn(request) {
                if (request.inbox !== undefined) {
                    request.inbox.deliver = (message) => {
                        deliveredTexts.push(message.text);

                        return true;
                    };
                    request.inbox.stopTask = (taskId) => {
                        stoppedIds.push(taskId);

                        return taskId === 'agent-1';
                    };
                    request.inbox.onOpen?.();
                }

                yield {
                    type: 'background_work',
                    tasks: ['Build app'],
                    taskItems: [{ id: 'bash-1', description: 'Build app', startedAt: 1000 }],
                    subagents: [{ id: 'agent-1', description: 'Inspect logs', startedAt: 1000, isInBackground: true, model: 'claude-sonnet-5-6', effort: 'high', contextTokens: 5000 }],
                    isReplying: true,
                };
                await turnGate;
                yield { type: 'text', text: 'Still running' };
                yield { type: 'turn_finished' };
            },
        };
        const service = new ChatService({ botStore, messageStore, runner, dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Start');
        await vi.waitFor(() => {
            expect(service.readTurnState(bot.id).subagents)
                .toHaveLength(1);
        });

        expect(await service.stopTask('missing-bot', 'agent-1'))
            .toBeUndefined();
        expect(await service.stopTask(bot.id, 'unknown-task'))
            .toBe(false);
        expect(await service.stopTask(bot.id, 'agent-1'))
            .toBe(true);

        expect(stoppedIds)
            .toEqual(['agent-1']);
        expect(deliveredTexts[0])
            .toContain('⟦from: the owner | instruction⟧');
        expect(deliveredTexts[0])
            .toContain('Inspect logs');
        expect(deliveredTexts[0])
            .toContain('Do not start it again unless the owner asks');
        // Main turn must still be running.
        expect(service.readTurnState(bot.id).isRunning)
            .toBe(true);

        releaseTurn();
        await finished;
    });

    it('offers the WhatsApp tools and paragraph only when the connector is set', async () => {
        const connector: WhatsAppConnector = {
            connect: () => Promise.resolve({ status: 'invalid-phone-number-id' }),
            disconnect: () => Promise.resolve(false),
        };
        const withWhatsApp = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const withWhatsAppService = new ChatService({ botStore, messageStore, runner: withWhatsApp, dataDir, whatsapp: connector });
        const withoutWhatsApp = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const withoutWhatsAppService = new ChatService({ botStore, messageStore, runner: withoutWhatsApp, dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(withWhatsAppService, bot.id);

        await withWhatsAppService.sendMessage(bot.id, 'Hi');
        await finished;

        const finishedWithout = waitForTurnFinish(withoutWhatsAppService, bot.id);

        await withoutWhatsAppService.sendMessage(bot.id, 'Hi');
        await finishedWithout;

        const toolNames = (withWhatsApp.receivedRequests[0]?.tools ?? []).map(item => `mcp__${PROFILE_SERVER_NAME}__${item.name}`);

        expect(toolNames)
            .toEqual(expect.arrayContaining(WHATSAPP_TOOL_FULL_NAMES));
        expect(withWhatsApp.receivedRequests[0]?.allowedTools)
            .toEqual(expect.arrayContaining(WHATSAPP_TOOL_FULL_NAMES));
        expect(withWhatsApp.receivedRequests[0]?.systemPrompt)
            .toContain('WhatsApp setup or messages');
        expect(withWhatsApp.receivedRequests[0]?.systemPrompt)
            .toContain('guide_read: chat-search, whatsapp.');
        expect(withoutWhatsApp.receivedRequests[0]?.allowedTools)
            .not.toContain(WHATSAPP_TOOL_FULL_NAMES[0]);
        expect(withoutWhatsApp.receivedRequests[0]?.systemPrompt)
            .not.toContain('whatsapp');
    });

    it('posts a system note for WhatsApp without starting a turn', async () => {
        const runner = new FakeAgentRunner([]);
        const service = new ChatService({ botStore, messageStore, runner, dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });

        const posted = await service.postSystemNote(bot.id, 'Only text messages are supported yet.');
        const storedMessages = (await service.listMessages(bot.id)) ?? [];

        expect(posted?.role)
            .toBe('system');
        expect(storedMessages.map(message => message.body))
            .toEqual([{ kind: 'text', text: 'Only text messages are supported yet.' }]);
        expect(runner.receivedRequests)
            .toEqual([]);
        await expect(service.postSystemNote('missing-bot', 'Note'))
            .resolves.toBeUndefined();
    });

    it('offers bot_create to the bot only when the approval gate exists', async () => {
        const toolCallReviewer = vi.fn(() => Promise.resolve({ decision: 'ask' as const, summary: 'Create a new bot.' }));
        const withGate = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const withGateService = new ChatService({ botStore, messageStore, runner: withGate, dataDir, toolCallReviewer, ruleStore: new RuleStore(opened.db) });
        const withoutGate = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const withoutGateService = new ChatService({ botStore, messageStore, runner: withoutGate, dataDir, ruleStore: new RuleStore(opened.db) });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(withGateService, bot.id);

        await withGateService.sendMessage(bot.id, 'Hi');
        await finished;

        const finishedWithout = waitForTurnFinish(withoutGateService, bot.id);

        await withoutGateService.sendMessage(bot.id, 'Hi');
        await finishedWithout;

        expect(withGate.receivedRequests[0]?.allowedTools)
            .toContain(BOT_CREATE_TOOL_FULL_NAME);
        expect(withGate.receivedRequests[0]?.allowedTools)
            .toContain(BOT_IMPORT_TEXT_TOOL_FULL_NAME);
        expect(withoutGate.receivedRequests[0]?.allowedTools)
            .not.toContain(BOT_CREATE_TOOL_FULL_NAME);
        expect(withoutGate.receivedRequests[0]?.allowedTools)
            .not.toContain(BOT_IMPORT_TEXT_TOOL_FULL_NAME);
    });

    it('lists the approved skills in the prompt and offers the skill changes only with the approval gate', async () => {
        const skillStore = new SkillStore(opened.db);
        const toolCallReviewer = vi.fn(() => Promise.resolve({ decision: 'ask' as const, summary: 'Add a skill.' }));
        const withGate = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const withGateService = new ChatService({ botStore, messageStore, runner: withGate, dataDir, toolCallReviewer, skillStore });
        const withoutGate = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const withoutGateService = new ChatService({ botStore, messageStore, runner: withoutGate, dataDir, skillStore });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });

        await skillStore.save(bot.id, { name: 'weekly-report', description: 'Writes the weekly report.', text: 'Step 1.' });
        const finished = waitForTurnFinish(withGateService, bot.id);

        await withGateService.sendMessage(bot.id, 'Hi');
        await finished;

        const finishedWithout = waitForTurnFinish(withoutGateService, bot.id);

        await withoutGateService.sendMessage(bot.id, 'Hi');
        await finishedWithout;

        expect(withGate.receivedRequests[0]?.systemPrompt)
            .toContain('- weekly-report: Writes the weekly report.');
        expect(withGate.receivedRequests[0]?.allowedTools)
            .toEqual(expect.arrayContaining(SKILL_TOOL_FULL_NAMES));
        expect(withoutGate.receivedRequests[0]?.allowedTools)
            .toEqual(expect.arrayContaining([SKILL_LIST_TOOL_FULL_NAME, SKILL_READ_TOOL_FULL_NAME]));
        expect(withoutGate.receivedRequests[0]?.allowedTools)
            .not.toContain(SKILL_ADD_TOOL_FULL_NAME);
    });

    it('writes the instructions of a new bot to its MEMORY.md and adds no rule', async () => {
        const ruleStore = new RuleStore(opened.db);
        const service = new ChatService({ botStore, messageStore, runner: new FakeAgentRunner([]), dataDir, ruleStore });
        const creator = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const created = await service.createBotFromTool(creator.id, { name: 'Ben', title: 'Grant tracker', instructions: 'Track grants.' });
        const memory = await readFile(join(dataDir, 'workspaces', created.id, 'MEMORY.md'), 'utf8');

        expect(memory)
            .toBe('Instructions from Ana when this bot was made:\n\nTrack grants.\n');
        expect(await ruleStore.list(created.id))
            .toEqual([]);
    });

    it.skipIf(process.platform === 'win32')('makes the memory file group-writable even under a strict umask', async () => {
        const service = new ChatService({ botStore, messageStore, runner: new FakeAgentRunner([]), dataDir });
        const creator = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const previousUmask = process.umask(0o077);

        try {
            const created = await service.createBotFromTool(creator.id, { name: 'Ben', title: 'Grant tracker', instructions: 'Track grants.' });
            const memoryStat = await stat(join(dataDir, 'workspaces', created.id, 'MEMORY.md'));

            expect(memoryStat.mode & 0o777)
                .toBe(0o660);
        } finally {
            process.umask(previousUmask);
        }
    });

    it('removes the new bot again when its memory file cannot be written', async () => {
        // A file where the workspaces folder should be makes the memory write fail.
        await writeFile(join(dataDir, 'workspaces'), 'not a folder');
        const service = new ChatService({ botStore, messageStore, runner: new FakeAgentRunner([]), dataDir });
        const creator = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });

        await expect(service.createBotFromTool(creator.id, { name: 'Ben', title: 'Grant tracker', instructions: 'Track grants.' }))
            .rejects.toThrow();
        expect((await botStore.list()).map(bot => bot.id))
            .toEqual([creator.id]);
    });

    it('allows only the profile tools and the export up front without the approval gate', async () => {
        const runner = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const browser = new BrowserControl({ devtoolsUrl: 'http://127.0.0.1:9' });
        const service = new ChatService({ botStore, messageStore, runner, dataDir, browser });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await finished;

        expect(runner.receivedRequests[0]?.allowedTools)
            .toEqual([UPDATE_PROFILE_TOOL_FULL_NAME, SET_MASCOT_TOOL_FULL_NAME, SHARE_FILE_TOOL_FULL_NAME, GUIDE_READ_TOOL_FULL_NAME, BOT_EXPORT_TOOL_FULL_NAME, ...CHAT_HISTORY_TOOL_FULL_NAMES]);
    });

    it('adds the browser tools and the browser paragraph when the bot has a browser', async () => {
        const runner = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const browser = new BrowserControl({ devtoolsUrl: 'http://127.0.0.1:9' });
        const service = new ChatService({ botStore, messageStore, runner, dataDir, browser, toolCallReviewer: () => Promise.resolve({ decision: 'allow' as const }) });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await finished;

        const turnRequest = runner.receivedRequests[0];

        expect(turnRequest?.allowedTools)
            .toEqual([UPDATE_PROFILE_TOOL_FULL_NAME, SET_MASCOT_TOOL_FULL_NAME, SHARE_FILE_TOOL_FULL_NAME, GUIDE_READ_TOOL_FULL_NAME, ...CHAT_HISTORY_TOOL_FULL_NAMES, ...BROWSER_TOOL_FULL_NAMES, BOT_CREATE_TOOL_FULL_NAME, BOT_EXPORT_TOOL_FULL_NAME, BOT_IMPORT_TOOL_FULL_NAME, BOT_IMPORT_TEXT_TOOL_FULL_NAME, BOT_DELETE_TOOL_FULL_NAME, BOT_SEND_TOOL_FULL_NAME]);
        expect(turnRequest?.systemPrompt)
            .toBe(buildSystemPrompt(bot, { hasBrowser: true, hasHandoffs: true }));
    });

    it('posts a secure form for a secret the bot asks for and offers the tool', async () => {
        const runner = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const botSecrets = new BotSecrets(new Vault(join(dataDir, 'vault')));
        const service = new ChatService({ botStore, messageStore, runner, dataDir, botSecrets, toolCallReviewer: () => Promise.resolve({ decision: 'allow' as const }) });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await finished;

        expect(runner.receivedRequests[0]?.allowedTools)
            .toContain(REQUEST_SECRET_TOOL_FULL_NAME);
        await expect(service.requestSecret(bot.id, 'GITHUB_PASSWORD', 'Sign in to GitHub', 'https://github.com/login'))
            .resolves.toEqual({ site: 'https://github.com' });

        const storedMessages = (await service.listMessages(bot.id)) ?? [];

        expect(storedMessages.at(-1)?.body)
            .toEqual({ kind: 'secureForm', prompt: 'Sign in to GitHub', secretName: 'GITHUB_PASSWORD', site: 'https://github.com', submitted: false });
    });

    it('offers browser_type_secret only when the bot has both a browser and the vault', async () => {
        const botSecrets = new BotSecrets(new Vault(join(dataDir, 'vault')));
        const browser = new BrowserControl({ devtoolsUrl: 'http://127.0.0.1:9' });
        const withBoth = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const vaultOnly = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const firstService = new ChatService({ botStore, messageStore, runner: withBoth, dataDir, botSecrets, browser, toolCallReviewer: () => Promise.resolve({ decision: 'allow' as const }) });
        const secondService = new ChatService({ botStore, messageStore, runner: vaultOnly, dataDir, botSecrets });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const firstFinished = waitForTurnFinish(firstService, bot.id);

        await firstService.sendMessage(bot.id, 'Hi');
        await firstFinished;

        const secondFinished = waitForTurnFinish(secondService, bot.id);

        await secondService.sendMessage(bot.id, 'Hi');
        await secondFinished;

        expect(withBoth.receivedRequests[0]?.allowedTools)
            .toContain(TYPE_SECRET_TOOL_FULL_NAME);
        expect(vaultOnly.receivedRequests[0]?.allowedTools).not.toContain(TYPE_SECRET_TOOL_FULL_NAME);
    });

    it('offers browser_fill_login only with a browser, Bitwarden and the approval gate', async () => {
        const botSecrets = new BotSecrets(new Vault(join(dataDir, 'vault')));
        const browser = new BrowserControl({ devtoolsUrl: 'http://127.0.0.1:9' });
        const bitwarden = { isConfigured: () => false } as unknown as BitwardenVault;
        const allow = (): Promise<{ decision: 'allow' }> => Promise.resolve({ decision: 'allow' as const });
        const complete = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const noBitwarden = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const noGate = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const services = [
            { runner: complete, service: new ChatService({ botStore, messageStore, runner: complete, dataDir, botSecrets, browser, bitwarden, toolCallReviewer: allow }) },
            { runner: noBitwarden, service: new ChatService({ botStore, messageStore, runner: noBitwarden, dataDir, botSecrets, browser, toolCallReviewer: allow }) },
            { runner: noGate, service: new ChatService({ botStore, messageStore, runner: noGate, dataDir, botSecrets, browser, bitwarden }) },
        ];
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });

        // Each turn finishes before the next service takes the same bot.
        await services.reduce(async (previous, { service }) => {
            await previous;

            const finished = waitForTurnFinish(service, bot.id);

            await service.sendMessage(bot.id, 'Hi');
            await finished;
        }, Promise.resolve());

        const toolNames = (runner: FakeAgentRunner): string[] => (runner.receivedRequests[0]?.tools ?? []).map(item => item.name);

        expect(complete.receivedRequests[0]?.allowedTools)
            .toContain(FILL_LOGIN_TOOL_FULL_NAME);
        expect(toolNames(complete))
            .toContain('browser_fill_login');
        expect(noBitwarden.receivedRequests[0]?.allowedTools).not.toContain(FILL_LOGIN_TOOL_FULL_NAME);
        expect(toolNames(noBitwarden)).not.toContain('browser_fill_login');
        expect(noGate.receivedRequests[0]?.allowedTools).not.toContain(FILL_LOGIN_TOOL_FULL_NAME);
        expect(toolNames(noGate)).not.toContain('browser_fill_login');
    });

    it('never lets the model type, or ask a form to overwrite, the Bitwarden account or a sign-in grant', async () => {
        const botSecrets = new BotSecrets(new Vault(join(dataDir, 'vault')));
        const browser = new BrowserControl({ devtoolsUrl: 'http://127.0.0.1:9' });
        const runner = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const service = new ChatService({ botStore, messageStore, runner, dataDir, botSecrets, browser, toolCallReviewer: () => Promise.resolve({ decision: 'allow' as const }) });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(service, bot.id);

        botSecrets.save(bot.id, 'BITWARDEN_ACCOUNT', 'https://vault.bitwarden.com', 'fake-account-json');
        botSecrets.save(bot.id, 'OAUTH_GOOGLE_CLIENT', 'https://accounts.google.com', 'fake-google-client');
        await service.sendMessage(bot.id, 'Hi');
        await finished;

        const typeTool = runner.receivedRequests[0]?.tools?.find(item => item.name === 'browser_type_secret');
        const bitwardenResult = await typeTool?.handler({ name: 'BITWARDEN_ACCOUNT' }, {});
        const oauthResult = await typeTool?.handler({ name: 'OAUTH_GOOGLE_CLIENT' }, {});

        expect(JSON.stringify(bitwardenResult))
            .toContain('never typed into a page');
        expect(JSON.stringify(oauthResult))
            .toContain('never typed into a page');
        await expect(service.requestSecret(bot.id, 'BITWARDEN_ACCOUNT', 'Sign in', 'https://vault.bitwarden.com'))
            .rejects.toThrow('belong to CloudBot');
    });

    it('gives the screen to the owner and posts a note when the bot asks for it', async () => {
        const screen = new ScreenHolder();
        const service = new ChatService({ botStore, messageStore, runner: new FakeAgentRunner([]), dataDir, screen });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });

        await service.requestScreen(bot.id, 'GitHub shows a check I cannot pass.');

        const lastMessage = ((await service.listMessages(bot.id)) ?? []).at(-1);

        expect(screen.holder)
            .toBe('person');
        expect(lastMessage?.role)
            .toBe('assistant');
        expect(lastMessage?.body)
            .toMatchObject({ kind: 'screenLink' });
        expect(JSON.stringify(lastMessage?.body))
            .toContain('GitHub shows a check I cannot pass.');
    });

    it('gives the screen back to the bot when the owner sends a message, and keeps it for a routine', async () => {
        const screen = new ScreenHolder();
        const runner = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const service = new ChatService({ botStore, messageStore, runner, dataDir, screen });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const routineFinished = waitForTurnFinish(service, bot.id);

        screen.giveToPerson();
        await service.sendMessage(bot.id, 'Check the schedule', 'routine');
        await routineFinished;

        expect(screen.holder)
            .toBe('person');

        const chatFinished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Go on');
        await chatFinished;

        expect(screen.holder)
            .toBe('bot');
    });

    it('keeps the screen with the bot when the note cannot be saved', async () => {
        const screen = new ScreenHolder();
        const service = new ChatService({ botStore, messageStore, runner: new FakeAgentRunner([]), dataDir, screen });

        await expect(service.requestScreen('missing-bot', 'Reason')).rejects.toThrow();
        expect(screen.holder)
            .toBe('bot');
    });

    it('does not take the screen from the owner when a second request fails', async () => {
        const screen = new ScreenHolder();
        const service = new ChatService({ botStore, messageStore, runner: new FakeAgentRunner([]), dataDir, screen });

        screen.giveToPerson();

        await expect(service.requestScreen('missing-bot', 'Reason')).rejects.toThrow();
        expect(screen.holder)
            .toBe('person');
    });

    it('allows the browser allow tools only with a browser and an allow store', async () => {
        const browser = new BrowserControl({ devtoolsUrl: 'http://127.0.0.1:1' });
        const allowStore = new BrowserAllowStore(opened.db);
        const withStore = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const withoutStore = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const firstService = new ChatService({ botStore, messageStore, runner: withStore, dataDir, browser, browserAllowStore: allowStore, toolCallReviewer: () => Promise.resolve({ decision: 'allow' as const }) });
        const secondService = new ChatService({ botStore, messageStore, runner: withoutStore, dataDir, browser });
        const firstFinished = waitForTurnFinish(firstService, bot.id);

        await firstService.sendMessage(bot.id, 'Hi');
        await firstFinished;

        const secondFinished = waitForTurnFinish(secondService, bot.id);

        await secondService.sendMessage(bot.id, 'Hi');
        await secondFinished;

        expect(withStore.receivedRequests[0]?.allowedTools)
            .toEqual(expect.arrayContaining(BROWSER_ALLOW_TOOL_FULL_NAMES));
        expect(withoutStore.receivedRequests[0]?.allowedTools)
            .not.toContain(BROWSER_ALLOW_TOOL_FULL_NAMES[0]);
    });

    it('allows request_screen only with a browser and a screen', async () => {
        const browser = new BrowserControl({ devtoolsUrl: 'http://127.0.0.1:1' });
        const withBoth = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const browserOnly = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const firstService = new ChatService({ botStore, messageStore, runner: withBoth, dataDir, browser, screen: new ScreenHolder(), toolCallReviewer: () => Promise.resolve({ decision: 'allow' as const }) });
        const secondService = new ChatService({ botStore, messageStore, runner: browserOnly, dataDir, browser });
        const firstFinished = waitForTurnFinish(firstService, bot.id);

        await firstService.sendMessage(bot.id, 'Hi');
        await firstFinished;

        const secondFinished = waitForTurnFinish(secondService, bot.id);

        await secondService.sendMessage(bot.id, 'Hi');
        await secondFinished;

        expect(withBoth.receivedRequests[0]?.allowedTools)
            .toContain(REQUEST_SCREEN_TOOL_FULL_NAME);
        expect(browserOnly.receivedRequests[0]?.allowedTools).not.toContain(REQUEST_SCREEN_TOOL_FULL_NAME);
    });

    it('saves the answer only in the vault, closes the form and refuses a second answer', async () => {
        const botSecrets = new BotSecrets(new Vault(join(dataDir, 'vault')));
        const service = new ChatService({ botStore, messageStore, runner: new FakeAgentRunner([]), dataDir, botSecrets });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });

        await service.requestSecret(bot.id, 'GITHUB_PASSWORD', 'Sign in to GitHub', 'https://github.com');

        const formMessage = ((await service.listMessages(bot.id)) ?? []).at(-1);
        const answered = await service.answerSetup(bot.id, formMessage?.id ?? '', 'secret', 'fake-password-1');

        expect(answered.body)
            .toMatchObject({ kind: 'secureForm', submitted: true });
        expect(botSecrets.read(bot.id, 'GITHUB_PASSWORD'))
            .toEqual({ site: 'https://github.com', value: 'fake-password-1' });

        const storedMessages = (await service.listMessages(bot.id)) ?? [];

        expect(storedMessages.at(-1)?.body)
            .toEqual({ kind: 'text', text: 'Saved GITHUB_PASSWORD for https://github.com. Tell the bot to continue.' });
        expect(JSON.stringify(storedMessages)).not.toContain('fake-password-1');
        await expect(service.answerSetup(bot.id, formMessage?.id ?? '', 'secret', 'fake-password-2'))
            .rejects.toThrow('already answered');
    });

    it('refuses a second answer that arrives while the first is saved', async () => {
        const botSecrets = new BotSecrets(new Vault(join(dataDir, 'vault')));
        const service = new ChatService({ botStore, messageStore, runner: new FakeAgentRunner([]), dataDir, botSecrets });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });

        await service.requestSecret(bot.id, 'GITHUB_PASSWORD', 'Sign in to GitHub', 'https://github.com');

        const formMessage = ((await service.listMessages(bot.id)) ?? []).at(-1);
        const answers = await Promise.allSettled([
            service.answerSetup(bot.id, formMessage?.id ?? '', 'secret', 'fake-password-1'),
            service.answerSetup(bot.id, formMessage?.id ?? '', 'secret', 'fake-password-2'),
        ]);

        expect(answers.map(answer => answer.status))
            .toEqual(['fulfilled', 'rejected']);
        expect(botSecrets.read(bot.id, 'GITHUB_PASSWORD')?.value)
            .toBe('fake-password-1');
    });

    it('does not answer a bot secret form through another bot', async () => {
        const botSecrets = new BotSecrets(new Vault(join(dataDir, 'vault')));
        const service = new ChatService({ botStore, messageStore, runner: new FakeAgentRunner([]), dataDir, botSecrets });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const otherBot = await botStore.create({ name: 'Bia', title: 'Assistant', description: '' });

        await service.requestSecret(bot.id, 'GITHUB_PASSWORD', 'Sign in', 'https://github.com');

        const formMessage = ((await service.listMessages(bot.id)) ?? []).at(-1);

        await expect(service.answerSetup(otherBot.id, formMessage?.id ?? '', 'secret', 'fake-password-1'))
            .rejects.toThrow('Setup is not active');
        expect(botSecrets.read(otherBot.id, 'GITHUB_PASSWORD'))
            .toBeUndefined();
    });

    it('refuses a secret request with an invalid name or a site without https', async () => {
        const botSecrets = new BotSecrets(new Vault(join(dataDir, 'vault')));
        const service = new ChatService({ botStore, messageStore, runner: new FakeAgentRunner([]), dataDir, botSecrets });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });

        await expect(service.requestSecret(bot.id, 'my password', 'p', 'https://github.com'))
            .rejects.toThrow('not valid');
        await expect(service.requestSecret(bot.id, 'PASSWORD', 'p', 'http://github.com'))
            .rejects.toThrow('must use https');
        expect((await service.listMessages(bot.id)) ?? [])
            .toEqual([]);
    });

    it('reads the owner rules for each turn and passes the blocked tools', async () => {
        const runner = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const ruleStore = new RuleStore(opened.db);
        const service = new ChatService({ botStore, messageStore, runner, dataDir, ruleStore });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(service, bot.id);

        await ruleStore.add(bot.id, { kind: 'block', text: 'Never delete files.', blockedTools: ['Bash(rm:*)'] });
        await service.sendMessage(bot.id, 'Hi');
        await finished;

        const turnRequest = runner.receivedRequests[0];

        expect(turnRequest?.disallowedTools)
            .toEqual(['Bash(rm:*)']);
        expect(turnRequest?.systemPrompt)
            .toContain('- Not allowed: Never delete files.');
    });

    it('pauses a tool call until the owner approves it in the chat', async () => {
        const runner = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const toolCallReviewer = vi.fn(() => Promise.resolve({ decision: 'ask' as const, summary: 'Send an email to Ana' }));
        const service = new ChatService({ botStore, messageStore, runner, dataDir, toolCallReviewer });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await finished;

        const reviewToolCall = runner.receivedRequests[0]?.reviewToolCall;
        const abortController = new AbortController();
        const pending = reviewToolCall?.({ toolName: 'send_email', input: {} }, abortController.signal);

        const question = await vi.waitFor(async () => {
            const messages = (await service.listMessages(bot.id)) ?? [];
            const found = messages.find(message => message.body.kind === 'choice');

            expect(found)
                .toBeDefined();

            return found;
        });

        const answered = await service.answerSetup(bot.id, question?.id ?? '', 'choice', 'approve');

        expect(answered.body)
            .toMatchObject({ kind: 'choice', isApproval: true, chosenId: 'approve' });
        await expect(pending)
            .resolves.toEqual({ isAllowed: true });
        await expect(service.answerSetup(bot.id, question?.id ?? '', 'choice', 'deny'))
            .rejects.toThrow('already answered');
    });

    it('reviews app_call as the tool of the app, and refuses one the owner blocked', async () => {
        const runner = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const ruleStore = new RuleStore(opened.db);
        const toolCallReviewer = vi.fn((_botId: string, call: { toolName: string }) => Promise.resolve(call.toolName === 'mcp__drive__search' ? { decision: 'allow' as const } : { decision: 'ask' as const, summary: 'Other' }));
        const service = new ChatService({ botStore, messageStore, runner, dataDir, ruleStore, toolCallReviewer });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(service, bot.id);

        await ruleStore.add(bot.id, { kind: 'block', text: 'Never delete files.', blockedTools: ['mcp__drive__delete'] });
        await service.sendMessage(bot.id, 'Hi');
        await finished;

        const review = runner.receivedRequests[0]?.reviewToolCall;
        const signal = new AbortController().signal;
        const callOf = (app: string, tool: string): { toolName: string; input: unknown } => ({ toolName: 'mcp__cloudbot__app_call', input: { app, tool } });
        const searchCall = callOf('drive', 'search');
        const deleteCall = callOf('drive', 'delete');
        const ownCall = callOf('cloudbot', 'app_list');

        expect(await review?.(searchCall, signal))
            .toEqual({ isAllowed: true });
        expect(await review?.(deleteCall, signal))
            .toEqual({ isAllowed: false, reason: 'The owner blocked this tool.' });
        expect(await review?.(ownCall, signal))
            .toMatchObject({ isAllowed: false });
        expect(toolCallReviewer)
            .toHaveBeenCalledTimes(1);
    });

    it('gives the turn a review that allows only the bot tools without an approval channel', async () => {
        const runner = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const service = new ChatService({ botStore, messageStore, runner, dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await finished;

        const review = runner.receivedRequests[0]?.reviewToolCall;
        const signal = new AbortController().signal;
        const botTool = await review?.({ toolName: 'mcp__cloudbot__update_profile', input: {} }, signal);
        const shell = await review?.({ toolName: 'Bash', input: { command: 'ls' } }, signal);

        expect(botTool)
            .toEqual({ isAllowed: true });
        expect(shell)
            .toMatchObject({ isAllowed: false });
    });

    it('closes approval questions left open by a restart', async () => {
        const toolCallReviewer = vi.fn(() => Promise.resolve({ decision: 'allow' as const }));
        const service = new ChatService({ botStore, messageStore, runner: new FakeAgentRunner([]), dataDir, toolCallReviewer });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const body = {
            kind: 'choice',
            prompt: 'The bot wants your approval. Send it',
            options: [{ id: 'approve', label: 'Approve' }, { id: 'deny', label: 'Deny' }],
            isApproval: true,
        };
        const stored = await messageStore.add({ botId: bot.id, role: 'assistant', kind: 'choice', content: body });

        await service.resumeQueue();

        const reloaded = await messageStore.getById(stored.id);

        expect(reloaded?.content)
            .toMatchObject({ chosenId: 'deny' });
        await expect(service.answerSetup(bot.id, stored.id, 'choice', 'approve'))
            .rejects.toThrow('already answered');
    });

    it('stops a turn without hanging when the stop arrives before the runner starts', async () => {
        const runner = new AbortOnlyRunner();
        const service = new ChatService({ botStore, messageStore, runner, dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });

        await service.sendMessage(bot.id, 'Hi');

        const finished = waitForTurnFinish(service, bot.id);

        await service.stopTurn(bot.id);
        await finished;

        const storedMessages = await service.listMessages(bot.id);

        expect(storedMessages?.map(message => message.role))
            .toEqual(['user']);
    });

    it('starts a fresh session when a resumed session fails before it starts', async () => {
        const resumeRunner = new FakeAgentRunner([
            { event: { type: 'turn_error', message: 'Session not found', isUsageLimit: false } },
        ]);
        const freshRunner = new FakeAgentRunner([
            { event: { type: 'session', sessionId: 'session-2' } },
            { event: { type: 'text', text: 'Fresh reply' } },
        ]);
        const runner: AgentRunner = {
            runTurn: (request: TurnRequest) => (request.sessionId === undefined
                ? freshRunner.runTurn(request)
                : resumeRunner.runTurn(request)),
        };
        const service = new ChatService({ botStore, messageStore, runner, dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });

        await botStore.setSessionId(bot.id, 'stale-session');

        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await finished;

        const storedMessages = await service.listMessages(bot.id);
        const storedBot = await botStore.getById(bot.id);

        expect(storedMessages?.map(message => message.body))
            .toEqual([{ kind: 'text', text: 'Hi' }, { kind: 'text', text: 'Fresh reply' }]);
        expect(storedBot?.sessionId)
            .toBe('session-2');
    });

    it('hands uploaded files to the next message and stores them on it', async () => {
        const { service, runner } = buildSetup([{ event: { type: 'text', text: 'Got it' } }]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const files = [new File([Buffer.from('hello')], 'notes.txt')];
        const summaries = await service.saveUploads(bot.id, files);
        const finished = waitForTurnFinish(service, bot.id);

        expect(summaries)
            .toEqual([{ name: 'notes.txt', mimeType: 'application/octet-stream', sizeBytes: 5 }]);

        const userMessage = await service.sendMessage(bot.id, 'Read this');

        await finished;

        expect(userMessage?.body)
            .toEqual({
                kind: 'text',
                text: 'Read this',
                attachments: [{ name: 'notes.txt', mimeType: 'application/octet-stream', sizeBytes: 5 }],
            });
        expect(runner.receivedRequests[0]?.prompt)
            .toContain(join(dataDir, 'uploads', bot.id));
        expect(runner.receivedRequests[0]?.prompt)
            .toContain('notes.txt');
    });

    it('keeps the author of a group message and puts the name in front for the bot', async () => {
        const runner = new FakeAgentRunner([{ event: { type: 'text', text: 'Hello' } }]);
        const service = new ChatService({ botStore, messageStore, runner, dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(service, bot.id);
        const userMessage = await service.sendOwnerMessage(bot.id, 'Plan the trip', 'maria');

        await finished;

        expect(userMessage?.body)
            .toEqual({ kind: 'text', text: 'Plan the trip', author: 'maria' });
        expect(runner.receivedRequests[0]?.prompt)
            .toContain('maria: Plan the trip');
    });

    it('lets only an admin or the owner of a group approve money', async () => {
        const service = new ChatService({ botStore, messageStore, runner: new FakeAgentRunner([]), dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const card = await messageStore.add({
            botId: bot.id,
            role: 'assistant',
            kind: 'choice',
            content: { kind: 'choice', prompt: 'Buy a ticket', options: [{ id: 'approve', label: 'Approve' }, { id: 'deny', label: 'Deny' }], isApproval: true, isElevated: true },
        });

        await expect(service.answerSetup(bot.id, card.id, 'choice', 'approve', 'member'))
            .rejects.toThrow('Only an admin or the owner');
        // Past the role check, nothing waits for this card any more.
        await expect(service.answerSetup(bot.id, card.id, 'choice', 'approve', 'admin'))
            .rejects.toThrow('no longer waiting');
        await expect(service.answerSetup(bot.id, card.id, 'choice', 'deny', 'member'))
            .rejects.toThrow('no longer waiting');
    });

    it('sends an uploaded image to the agent as image input', async () => {
        const { service, runner } = buildSetup([{ event: { type: 'text', text: 'A cat' } }]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const pngBytes = buildPng(4, 4);
        const files = [new File([pngBytes], 'photo.png')];
        const finished = waitForTurnFinish(service, bot.id);

        await service.saveUploads(bot.id, files);
        await service.sendMessage(bot.id, 'What is this?');
        await finished;

        expect(runner.receivedRequests[0]?.images)
            .toEqual([{ mediaType: 'image/png', data: pngBytes.toString('base64') }]);
    });

    it('attaches uploads only to the message sent right after them', async () => {
        const { service, runner } = buildSetup([
            { event: { type: 'session', sessionId: 'session-1' } },
            { event: { type: 'text', text: 'Done' } },
        ]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const files = [new File([Buffer.from('hello')], 'notes.txt')];
        const firstFinished = waitForTurnFinish(service, bot.id);

        await service.saveUploads(bot.id, files);
        await service.sendMessage(bot.id, 'first');
        await firstFinished;

        const secondFinished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'second');
        await secondFinished;

        expect(runner.receivedRequests[0]?.prompt)
            .toContain(join(dataDir, 'uploads', bot.id));
        expect(runner.receivedRequests[1]?.prompt)
            .toBe(owner('second'));
    });

    it('returns undefined for uploads to an unknown bot', async () => {
        const { service } = buildSetup([]);
        const files = [new File([Buffer.from('hello')], 'notes.txt')];

        expect(await service.saveUploads('missing-bot', files))
            .toBeUndefined();
    });

    it('keeps uploads outside the workspace, in the agent upload root when an agent user is set', () => {
        const agentService = new ChatService({ botStore, messageStore, runner: new FakeAgentRunner([]), dataDir, agentUser: 'bot' });
        const plainService = new ChatService({ botStore, messageStore, runner: new FakeAgentRunner([]), dataDir });

        expect(agentService.uploadDirFor('bot-1'))
            .toBe('/var/lib/cloudbot-uploads/bot-1');
        expect(plainService.uploadDirFor('bot-1'))
            .toBe(join(dataDir, 'uploads', 'bot-1'));
    });

    it('gives the agent the upload folder as an extra directory on every turn', async () => {
        const { service, runner } = buildSetup([{ event: { type: 'text', text: 'Done' } }]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const firstFinished = waitForTurnFinish(service, bot.id);

        await service.saveUploads(bot.id, [new File(['hello'], 'notes.txt')]);
        await service.sendMessage(bot.id, 'first');
        await firstFinished;

        const secondFinished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'second');
        await secondFinished;

        expect(runner.receivedRequests[0]?.additionalDirectories)
            .toEqual([join(dataDir, 'uploads', bot.id)]);
        expect(runner.receivedRequests[1]?.additionalDirectories)
            .toEqual([join(dataDir, 'uploads', bot.id)]);
    });

    it('removes a file that was never sent after one day and keeps a newer one', async () => {
        const { service } = buildSetup([]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const dayMs = 24 * 60 * 60 * 1000;

        await service.saveUploads(bot.id, [new File(['hello'], 'notes.txt')]);

        const keptEarly = await service.cleanUploads(Date.now() + dayMs / 2);
        const uploadDir = join(dataDir, 'uploads', bot.id);

        expect(keptEarly)
            .toEqual([]);
        expect(await readdir(uploadDir))
            .toHaveLength(1);

        const removed = await service.cleanUploads(Date.now() + dayMs * 2);

        expect(removed)
            .toHaveLength(1);
        expect(await readdir(uploadDir))
            .toEqual([]);
        expect(await service.listPendingUploads(bot.id))
            .toEqual([]);
    });

    it('removes a sent file after the retention time and not before', async () => {
        const { service } = buildSetup([{ event: { type: 'session', sessionId: 'session-1' } }, { event: { type: 'text', text: 'Done' } }]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const dayMs = 24 * 60 * 60 * 1000;
        const finished = waitForTurnFinish(service, bot.id);

        await service.saveUploads(bot.id, [new File(['hello'], 'notes.txt')]);
        await service.sendMessage(bot.id, 'read it');
        await finished;

        const uploadDir = join(dataDir, 'uploads', bot.id);

        expect(await service.cleanUploads(Date.now() + dayMs * 10))
            .toEqual([]);
        expect(await readdir(uploadDir))
            .toHaveLength(1);
        expect(await service.cleanUploads(Date.now() + dayMs * 31))
            .toHaveLength(1);
        expect(await readdir(uploadDir))
            .toEqual([]);
    });

    it('removes shared copies after the retention time and keeps recent ones', async () => {
        const { service } = buildSetup([]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const dayMs = 24 * 60 * 60 * 1000;
        const workspace = service.workspaceFor(bot.id);

        await mkdir(workspace, { recursive: true });
        await writeFile(join(workspace, 'report.txt'), 'report');
        await service.shareFile(bot.id, 'report.txt');

        const shareDir = service.shareDirFor(bot.id);

        expect(await service.cleanUploads(Date.now() + dayMs * 10))
            .toEqual([]);
        expect(await readdir(shareDir))
            .toHaveLength(1);

        const removed = await service.cleanUploads(Date.now() + dayMs * 31);

        expect(removed)
            .toHaveLength(1);
        expect(await readdir(shareDir))
            .toEqual([]);
    });

    it('keeps a shared copy that is newer than the retention time even when an older one goes', async () => {
        const { service } = buildSetup([]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const dayMs = 24 * 60 * 60 * 1000;
        const workspace = service.workspaceFor(bot.id);

        await mkdir(workspace, { recursive: true });
        await writeFile(join(workspace, 'a.txt'), 'a');
        await writeFile(join(workspace, 'b.txt'), 'b');
        await service.shareFile(bot.id, 'a.txt');
        await service.shareFile(bot.id, 'b.txt');

        const shareDir = service.shareDirFor(bot.id);
        const [oldName] = await readdir(shareDir);
        const oldTime = new Date(Date.now() - dayMs * 40);

        await utimes(join(shareDir, oldName ?? ''), oldTime, oldTime);
        await service.cleanUploads();

        const remaining = await readdir(shareDir);

        expect(remaining)
            .toHaveLength(1);
        expect(remaining)
            .not.toContain(oldName);
    });

    it('leaves no copy when the message of a shared file cannot be saved', async () => {
        const { service } = buildSetup([]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const workspace = service.workspaceFor(bot.id);

        await mkdir(workspace, { recursive: true });
        await writeFile(join(workspace, 'report.txt'), 'report');
        vi.spyOn(messageStore, 'add')
            .mockRejectedValueOnce(new Error('disk full'));

        await expect(service.shareFile(bot.id, 'report.txt'))
            .rejects.toThrow('disk full');
        expect(await readdir(service.shareDirFor(bot.id)))
            .toEqual([]);
    });

    it('posts a screenshot to the chat as a png file that can be downloaded', async () => {
        const { service } = buildSetup([]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

        await service.shareScreenshot(bot.id, pngBytes.toString('base64'));

        const storedMessages = (await service.listMessages(bot.id)) ?? [];
        const fileMessage = storedMessages.find(message => message.body.kind === 'file');

        expect(fileMessage?.body)
            .toMatchObject({ kind: 'file', mimeType: 'image/png', sizeBytes: 8 });

        const download = await service.findSharedFile(bot.id, fileMessage?.id ?? '');

        expect(await readFile(download?.absolutePath ?? ''))
            .toEqual(pngBytes);
    });

    it('refuses an empty screenshot and leaves no copy when its message cannot be saved', async () => {
        const { service } = buildSetup([]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });

        await expect(service.shareScreenshot(bot.id, ''))
            .rejects.toThrow('empty or too large');
        vi.spyOn(messageStore, 'add')
            .mockRejectedValueOnce(new Error('disk full'));
        await expect(service.shareScreenshot(bot.id, 'iVBORw0KGgo='))
            .rejects.toThrow('disk full');
        expect(await readdir(service.shareDirFor(bot.id)))
            .toEqual([]);
    });

    it('names a screenshot after the UTC time it was taken', () => {
        expect(buildScreenshotName(new Date(Date.UTC(2026, 9, 21, 3, 15, 42))))
            .toBe('screenshot-2026-10-21-03-15-42.png');
    });

    // Codex sent the generated image and the chat dropped it, so the owner saw only the text. See issue #340.
    it('posts an image the model generated as a file in the chat, before the reply', async () => {
        const pngBytes = buildPng(4, 3);
        const { service } = buildSetup([
            { event: { type: 'image', data: pngBytes.toString('base64') } },
            { event: { type: 'text', text: 'Here is a crochet idea.' } },
        ]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Make me an image');
        await finished;

        const storedMessages = (await service.listMessages(bot.id)) ?? [];
        const fileMessage = storedMessages.find(message => message.body.kind === 'file');

        expect(storedMessages.map(message => message.body.kind))
            .toEqual(['text', 'file', 'text']);
        expect(fileMessage?.body)
            .toMatchObject({ kind: 'file', mimeType: 'image/png', sizeBytes: pngBytes.length });
        expect(JSON.stringify(fileMessage?.body))
            .toMatch(/"name":"image-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.png"/);

        const download = await service.findSharedFile(bot.id, fileMessage?.id ?? '');

        expect(await readFile(download?.absolutePath ?? ''))
            .toEqual(pngBytes);
    });

    it('drops generated bytes that are not an image and still posts the reply', async () => {
        const consoleError = vi.spyOn(console, 'error')
            .mockImplementation(() => undefined);
        const notAnImage = Buffer.from('<svg onload="alert(1)"></svg>');
        const { service } = buildSetup([
            { event: { type: 'image', data: notAnImage.toString('base64') } },
            { event: { type: 'text', text: 'Done.' } },
        ]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Make me an image');
        await finished;

        const storedMessages = (await service.listMessages(bot.id)) ?? [];

        expect(storedMessages.map(message => message.body.kind))
            .toEqual(['text', 'text']);
        expect(consoleError)
            .toHaveBeenCalled();
    });

    it('opens the Screen panel once in a turn when the bot opens pages in its browser', async () => {
        const browser = new BrowserControl({ devtoolsUrl: 'http://127.0.0.1:9' });
        const page = { title: 'Google', url: 'https://www.google.com/', text: 'Search', textStart: 0, textLength: 6, elements: [] };

        vi.spyOn(browser, 'open')
            .mockResolvedValue(page);

        const openTwiceRunner: AgentRunner = {
            async* runTurn(request: TurnRequest): AsyncGenerator<AgentEvent> {
                const openTool = request.tools?.find(candidate => candidate.name === 'browser_open');

                await openTool?.handler({ url: 'https://www.google.com' }, {});
                await openTool?.handler({ url: 'https://example.com' }, {});
                yield { type: 'text', text: 'The browser is open on Google.' };
            },
        };
        const service = new ChatService({ botStore, messageStore, runner: openTwiceRunner, dataDir, browser });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const seenEvents: string[] = [];

        service.subscribe(bot.id, (event: ChatEvent) => {
            seenEvents.push(describeEvent(event));
        });

        const firstFinished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Open the browser');
        await firstFinished;

        const secondFinished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Open it again');
        await secondFinished;

        expect(seenEvents.filter(event => event === 'screen'))
            .toHaveLength(2);
    });

    it('keeps the files of a turn that is still running, however old they are', async () => {
        const service = new ChatService({ botStore, messageStore, runner: new AbortOnlyRunner(), dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const dayMs = 24 * 60 * 60 * 1000;

        await service.saveUploads(bot.id, [new File(['hello'], 'notes.txt')]);
        await service.sendMessage(bot.id, 'read it');

        expect(await service.cleanUploads(Date.now() + dayMs * 90))
            .toEqual([]);
        expect(await readdir(join(dataDir, 'uploads', bot.id)))
            .toHaveLength(1);

        const finished = waitForTurnFinish(service, bot.id);

        await service.stopTurn(bot.id);
        await finished;
    });

    it('builds the image from the bytes kept in memory, even when the file is gone from disk', async () => {
        const { service, runner } = buildSetup([{ event: { type: 'text', text: 'A cat' } }]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const pngBytes = buildPng(4, 4);

        await service.saveUploads(bot.id, [new File([pngBytes], 'photo.png')]);

        const uploadDir = join(dataDir, 'uploads', bot.id);
        const [storedName] = await readdir(uploadDir);
        const storedPath = join(uploadDir, storedName ?? '');

        await rm(storedPath);

        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'What is this?');
        await finished;

        expect(runner.receivedRequests[0]?.images)
            .toEqual([{ mediaType: 'image/png', data: pngBytes.toString('base64') }]);
    });

    it('refuses an upload that would give the next message more than 10 files', async () => {
        const { service } = buildSetup([]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const tenFiles = Array.from({ length: 10 }, (_value, index) => new File(['x'], `file-${String(index)}.txt`));

        await service.saveUploads(bot.id, tenFiles);

        await expect(service.saveUploads(bot.id, [new File(['x'], 'extra.txt')]))
            .rejects.toBeInstanceOf(PendingUploadLimitError);

        const uploadDir = join(dataDir, 'uploads', bot.id);

        expect(await readdir(uploadDir))
            .toHaveLength(10);
    });

    it('refuses an upload that would give the next message more than 20 MB and keeps nothing', async () => {
        const { service } = buildSetup([]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const largeFile = new File([Buffer.alloc(21 * 1024 * 1024)], 'large.bin');

        await expect(service.saveUploads(bot.id, [largeFile]))
            .rejects.toBeInstanceOf(PendingUploadLimitError);

        const uploadDir = join(dataDir, 'uploads', bot.id);

        expect(await readdir(uploadDir))
            .toEqual([]);
    });

    it('keeps the files of a message that failed to save, ahead of the upload that came in meanwhile', async () => {
        const { service, runner } = buildSetup([
            { event: { type: 'session', sessionId: 'session-1' } },
            { event: { type: 'text', text: 'Done' } },
        ]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });

        await service.saveUploads(bot.id, [new File(['a'], 'first.txt')]);
        const addSpy = vi.spyOn(messageStore, 'add');

        addSpy.mockImplementationOnce(async () => {
            await service.saveUploads(bot.id, [new File(['b'], 'second.txt')]);

            throw new Error('database is busy');
        });

        await expect(service.sendMessage(bot.id, 'first'))
            .rejects.toThrow('database is busy');

        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'second');
        await finished;

        expect(runner.receivedRequests[0]?.prompt)
            .toMatch(/first\.txt[^]*second\.txt/);
    });

    it('takes uploads while a turn runs and keeps them for the next message', async () => {
        const service = new ChatService({ botStore, messageStore, runner: new AbortOnlyRunner(), dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });

        await service.sendMessage(bot.id, 'Hi');

        await service.saveUploads(bot.id, [new File(['x'], 'late.txt')]);

        const finished = waitForTurnFinish(service, bot.id);

        await service.stopTurn(bot.id);
        await finished;

        expect(await service.listPendingUploads(bot.id))
            .toMatchObject([{ name: 'late.txt' }]);
    });

    it('puts the uploads back for the next message when the agent never starts', async () => {
        const { service } = buildSetup([{ event: { type: 'turn_error', message: 'Could not start the agent.', isUsageLimit: false } }]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(service, bot.id);

        await service.saveUploads(bot.id, [new File(['hello'], 'notes.txt')]);
        await service.sendMessage(bot.id, 'Read this');
        await finished;

        const queued = await service.listPendingUploads(bot.id);

        expect(queued?.map(upload => upload.name))
            .toEqual(['notes.txt']);
    });

    it('puts the uploads back when a stop arrives before the agent sends its session', async () => {
        const service = new ChatService({ botStore, messageStore, runner: new AbortOnlyRunner(), dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });

        await service.saveUploads(bot.id, [new File(['hello'], 'notes.txt')]);
        await service.sendMessage(bot.id, 'Read this');

        const finished = waitForTurnFinish(service, bot.id);

        await service.stopTurn(bot.id);
        await finished;

        const queued = await service.listPendingUploads(bot.id);

        expect(queued?.map(upload => upload.name))
            .toEqual(['notes.txt']);
    });

    it('lists the waiting files and removes one of them together with its file', async () => {
        const { service } = buildSetup([]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });

        await service.saveUploads(bot.id, [new File(['a'], 'a.txt'), new File(['b'], 'b.txt')]);

        const queued = await service.listPendingUploads(bot.id);
        const firstId = queued?.[0]?.id ?? '';

        expect(queued?.map(upload => upload.name))
            .toEqual(['a.txt', 'b.txt']);
        expect(await service.removePendingUpload(bot.id, firstId))
            .toBe(true);
        expect(await service.removePendingUpload(bot.id, firstId))
            .toBe(false);

        const remaining = await service.listPendingUploads(bot.id);

        expect(remaining?.map(upload => upload.name))
            .toEqual(['b.txt']);
        expect(await readdir(join(dataDir, 'uploads', bot.id)))
            .toHaveLength(1);
        expect(await service.listPendingUploads('missing-bot'))
            .toBeUndefined();
    });

    it('caps the next message at the configured upload size instead of a fixed 20 MB', async () => {
        const service = new ChatService({ botStore, messageStore, runner: new FakeAgentRunner([]), dataDir, maxUploadBytes: 1024 });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const twoKilobytes = new File([Buffer.alloc(2048)], 'big.bin');

        await expect(service.saveUploads(bot.id, [twoKilobytes]))
            .rejects.toBeInstanceOf(PendingUploadLimitError);
    });

    it('keeps the workspace under the one path the service exposes', () => {
        const { service } = buildSetup([]);

        expect(service.workspaceFor('bot-1'))
            .toBe(join(dataDir, 'workspaces', 'bot-1'));
    });

    it('puts the workspace under the agent workspace root when the agent runs as its own user', () => {
        const agentService = new ChatService({ botStore, messageStore, runner: new FakeAgentRunner([]), dataDir, agentUser: 'bot' });

        expect(agentService.workspaceFor('bot-1'))
            .toBe('/var/lib/cloudbot-workspaces/bot-1');
    });
});

describe('ChatService model choices', () => {
    let dataDir: string;
    let opened: OpenedDatabase;
    let botStore: BotStore;
    let messageStore: MessageStore;
    let modelStore: ModelStore;

    beforeEach(async () => {
        dataDir = await mkdtemp(join(tmpdir(), 'cloudbot-models-'));
        opened = await openDatabase(':memory:');
        botStore = new BotStore(opened.db);
        messageStore = new MessageStore(opened.db);
        modelStore = new ModelStore(opened.db);
    });

    afterEach(async () => {
        opened.close();
        await rm(dataDir, { recursive: true, force: true, maxRetries: CLEANUP_RETRIES });
    });

    // Sends one message from the given source, waits for its turn and returns the model the runner got.
    async function runOneTurn(service: ChatService, runner: FakeAgentRunner, botId: string, source: 'chat' | 'routine'): Promise<string | null | undefined> {
        const finished = waitForTurnFinish(service, botId);

        await service.sendMessage(botId, 'Hi', source);
        await finished;

        return runner.receivedRequests[0]?.model;
    }

    it('runs a routine turn on the routines choice', async () => {
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const runner = new FakeAgentRunner(REPLY_SCRIPT.map(event => ({ event })));
        const service = new ChatService({ botStore, messageStore, runner, dataDir, modelStore });

        await modelStore.set(bot.id, { chat: 'haiku', routines: 'opus', checkins: null, webhooks: null, search: null, browsing: null, documents: null });

        expect(await runOneTurn(service, runner, bot.id, 'routine'))
            .toBe('opus');
    });

    it('runs a chat turn on the chat choice, not the routines one', async () => {
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const runner = new FakeAgentRunner(REPLY_SCRIPT.map(event => ({ event })));
        const service = new ChatService({ botStore, messageStore, runner, dataDir, modelStore });

        await modelStore.set(bot.id, { chat: 'haiku', routines: 'opus', checkins: null, webhooks: null, search: null, browsing: null, documents: null });

        expect(await runOneTurn(service, runner, bot.id, 'chat'))
            .toBe('haiku');
    });

    it('runs a routine turn on the chat choice when no routines choice is set', async () => {
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const runner = new FakeAgentRunner(REPLY_SCRIPT.map(event => ({ event })));
        const service = new ChatService({ botStore, messageStore, runner, dataDir, modelStore });

        await modelStore.set(bot.id, { chat: 'sonnet', routines: null, checkins: null, webhooks: null, search: null, browsing: null, documents: null });

        expect(await runOneTurn(service, runner, bot.id, 'routine'))
            .toBe('sonnet');
    });

    it('gives a browsing helper its own model and the browser tools, and allows the Agent tool', async () => {
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const runner = new FakeAgentRunner(REPLY_SCRIPT.map(event => ({ event })));
        const browser = new BrowserControl({ devtoolsUrl: 'http://127.0.0.1:9' });
        const service = new ChatService({ botStore, messageStore, runner, dataDir, modelStore, browser });

        await modelStore.set(bot.id, { chat: null, routines: null, checkins: null, webhooks: null, search: null, browsing: 'haiku', documents: null });

        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await finished;

        const request = runner.receivedRequests[0];

        expect(request?.agents)
            .toMatchObject({ browsing: { model: 'haiku', tools: BROWSER_TOOL_FULL_NAMES } });
        expect(request?.allowedTools)
            .toContain('Agent');
        expect(request?.systemPrompt)
            .toContain('browsing helper');
    });

    it('passes the owner blocked tools to every helper', async () => {
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const runner = new FakeAgentRunner(REPLY_SCRIPT.map(event => ({ event })));
        const browser = new BrowserControl({ devtoolsUrl: 'http://127.0.0.1:9' });
        const ruleStore = new RuleStore(opened.db);
        const service = new ChatService({ botStore, messageStore, runner, dataDir, modelStore, browser, ruleStore });
        // The fourth browser tool is browser_click.
        const blockedTool = BROWSER_TOOL_FULL_NAMES[3] ?? '';

        await ruleStore.add(bot.id, { kind: 'block', text: 'Never click.', blockedTools: [blockedTool] });
        await modelStore.set(bot.id, { chat: null, routines: null, checkins: null, webhooks: null, search: null, browsing: 'haiku', documents: 'sonnet' });

        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await finished;

        const agents = runner.receivedRequests[0]?.agents ?? {};

        expect(agents.browsing?.disallowedTools)
            .toEqual([...CLI_DISALLOWED_TOOLS, blockedTool]);
        expect(agents.documents?.disallowedTools)
            .toEqual([...CLI_DISALLOWED_TOOLS, blockedTool]);
    });

    it('sends no helper and no Agent tool when no helper is chosen', async () => {
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const runner = new FakeAgentRunner(REPLY_SCRIPT.map(event => ({ event })));
        const service = new ChatService({ botStore, messageStore, runner, dataDir, modelStore });
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await finished;

        expect(runner.receivedRequests[0]?.agents)
            .toBeUndefined();
        expect(runner.receivedRequests[0]?.allowedTools)
            .not.toContain('Agent');
    });

    it('lets the bot change its models with models_set when a model store is set', async () => {
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const runner = new FakeAgentRunner(REPLY_SCRIPT.map(event => ({ event })));
        const service = new ChatService({ botStore, messageStore, runner, dataDir, modelStore, toolCallReviewer: () => Promise.resolve({ decision: 'allow' as const }) });
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Hi');
        await finished;

        expect(runner.receivedRequests[0]?.allowedTools)
            .toContain('mcp__cloudbot__models_set');
        expect(runner.receivedRequests[0]?.systemPrompt)
            .toContain('guide_read: chat-search, models.');
        expect(runner.receivedRequests[0]?.systemPrompt)
            .toContain('Never guess which provider or model is in use');
    });

    it('leaves the model to the CLI default when nothing is chosen', async () => {
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const runner = new FakeAgentRunner(REPLY_SCRIPT.map(event => ({ event })));
        const service = new ChatService({ botStore, messageStore, runner, dataDir, modelStore });

        expect(await runOneTurn(service, runner, bot.id, 'routine'))
            .toBeUndefined();
    });

    it('switches a live routine process to the chat model and effort before delivering an owner chat message, and on sheet changes', async () => {
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });

        await modelStore.set(bot.id, { chat: 'sonnet', routines: 'opus', checkins: null, webhooks: null, search: null, browsing: null, documents: null });
        await modelStore.setEfforts(bot.id, { chat: 'medium', routines: 'low', checkins: null, webhooks: null, search: null, browsing: null, documents: null });

        const calls: string[] = [];
        let releaseRoutine: (() => void) | undefined;
        let routineStarted: (() => void) | undefined;
        const routineReady = new Promise<void>((resolve) => {
            routineStarted = resolve;
        });

        const runner: AgentRunner = {
            async* runTurn(request: TurnRequest): AsyncIterable<AgentEvent> {
                expect(request.model)
                    .toBe('opus');
                expect(request.effort)
                    .toBe('low');

                yield { type: 'session', sessionId: 's-routine', model: 'claude-opus-5-6' };
                yield { type: 'background_work', tasks: [], subagents: [{ id: 'sub-1', description: 'Routine worker', startedAt: 1, isInBackground: true }], isReplying: false };

                if (request.inbox !== undefined) {
                    request.inbox.setModel = (model) => {
                        calls.push(`setModel:${model ?? 'default'}`);

                        return Promise.resolve(model === 'sonnet' ? 'claude-sonnet-5-6' : model === 'haiku' ? 'claude-haiku-5-5' : 'claude-opus-5-6');
                    };
                    request.inbox.setEffort = (effort) => {
                        calls.push(`setEffort:${effort ?? 'default'}`);

                        return Promise.resolve(effort !== null);
                    };
                    request.inbox.deliver = (message) => {
                        calls.push(`deliver:${message.text}`);
                        message.onRead?.();

                        return true;
                    };
                    request.inbox.onOpen?.();
                }

                routineStarted?.();
                await new Promise<void>((resolve) => {
                    releaseRoutine = resolve;
                });
                yield { type: 'turn_finished' };
            },
        };

        const service = new ChatService({ botStore, messageStore, runner, dataDir, modelStore });
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Run nightly routine', 'routine');
        await routineReady;

        // While the routine runs on Opus/low and before any chat message, live runtime reports Opus/low.
        expect(service.getLiveRuntime(bot.id))
            .toMatchObject({ provider: 'claude', model: 'claude-opus-5-6', requestedModel: 'opus', effort: 'low' });

        // Owner sends a chat message: live process MUST switch to Sonnet/medium BEFORE delivering the message.
        await service.sendMessage(bot.id, 'Hello from owner chat');
        await vi.waitFor(() => {
            expect(calls.some(entry => entry.startsWith('deliver:')))
                .toBe(true);
        });
        expect(calls.slice(0, 3))
            .toEqual(['setModel:sonnet', 'setEffort:medium', expect.stringContaining('Hello from owner chat')]);
        expect(service.getLiveRuntime(bot.id))
            .toMatchObject({ provider: 'claude', model: 'claude-sonnet-5-6', requestedModel: 'sonnet', effort: 'medium' });

        // Owner changes model to haiku and clears effort to provider default in the "..." sheet while process lives.
        await modelStore.set(bot.id, { chat: 'haiku', routines: 'opus', checkins: null, webhooks: null, search: null, browsing: null, documents: null });
        await modelStore.setEfforts(bot.id, { chat: null, routines: 'low', checkins: null, webhooks: null, search: null, browsing: null, documents: null });
        await service.applyChatModelChoice(bot.id);

        expect(calls.slice(3))
            .toEqual(['setModel:haiku', 'setEffort:default']);
        // Model switched live to haiku, but effort could not be cleared live so it still answers on medium.
        expect(service.getLiveRuntime(bot.id))
            .toMatchObject({ provider: 'claude', model: 'claude-haiku-5-5', requestedModel: 'haiku', effort: 'medium' });

        releaseRoutine?.();
        await finished;
        await vi.waitFor(() => {
            expect(service.getLiveRuntime(bot.id))
                .toBeUndefined();
        });
    });

    it('persists chat context usage per bot and thread across restarts and clears it on reset or delete', async () => {
        const settingsStore = new SettingsStore(opened.db);
        const runner: AgentRunner = {
            async* runTurn(request: TurnRequest): AsyncGenerator<AgentEvent> {
                await Promise.resolve();

                if (request.prompt.includes('thread message')) {
                    yield { type: 'session', sessionId: 'sess-thread' };
                    yield { type: 'text', text: 'Thread reply' };
                    yield { type: 'turn_finished', contextTokens: 120_000, contextWindow: 400_000 };

                    return;
                }

                yield { type: 'session', sessionId: 'sess-main' };
                yield { type: 'text', text: 'Main reply' };
                yield { type: 'turn_finished', contextTokens: 350_000, contextWindow: 400_000 };
            },
        };
        const firstService = new ChatService({ botStore, messageStore, settingsStore, runner, dataDir });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const thread = await firstService.createThread(bot.id);

        if (thread === undefined || thread === 'full') {
            throw new Error('Expected a created thread');
        }

        const mainDone = waitForTurnFinish(firstService, bot.id);

        await firstService.sendMessage(bot.id, 'main message');
        await mainDone;

        const threadDone = waitForTurnFinish(firstService, thread.id);

        await firstService.sendMessage(thread.id, 'thread message');
        await threadDone;

        await vi.waitFor(async () => {
            expect(await settingsStore.get('chat_context_usage'))
                .toContain(thread.id);
        });

        // Simulate a server restart with a fresh ChatService instance reading from the same database.
        const restartedService = new ChatService({ botStore, messageStore, settingsStore, runner, dataDir });

        await restartedService.resumeQueue();
        expect(restartedService.readTurnState(bot.id).contextUsage)
            .toEqual({ usedTokens: 350_000, windowTokens: 400_000 });
        expect(restartedService.readTurnState(thread.id).contextUsage)
            .toEqual({ usedTokens: 120_000, windowTokens: 400_000 });

        // Deleting a thread clears its persisted context while keeping the main chat's context.
        expect(await restartedService.removeThread(bot.id, thread.id))
            .toBe(true);
        await vi.waitFor(async () => {
            expect(await settingsStore.get('chat_context_usage'))
                .not.toContain(thread.id);
        });

        const secondRestart = new ChatService({ botStore, messageStore, settingsStore, runner, dataDir });

        await secondRestart.resumeQueue();
        expect(secondRestart.readTurnState(bot.id).contextUsage)
            .toEqual({ usedTokens: 350_000, windowTokens: 400_000 });
        expect(secondRestart.readTurnState(thread.id).contextUsage)
            .toBeUndefined();
    });

    it('normalizes previously persisted 1M context window to the provider compaction limit on restart', async () => {
        const settingsStore = new SettingsStore(opened.db);
        const runner = new FakeAgentRunner([]);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });

        await botStore.setSessionId(bot.id, 'sess-1');
        await settingsStore.set('chat_context_usage', JSON.stringify({
            [bot.id]: { usedTokens: 200_000, windowTokens: 1_000_000 },
        }));

        const providerTools = {
            providerFor: vi.fn(() => Promise.resolve('claude' as const)),
        } as unknown as NonNullable<ConstructorParameters<typeof ChatService>[0]['providerTools']>;
        const service = new ChatService({ botStore, messageStore, settingsStore, runner, dataDir, providerTools });

        await service.resumeQueue();
        expect(service.readTurnState(bot.id).contextUsage)
            .toEqual({ usedTokens: 200_000, windowTokens: 400_000 });
    });

    it('gives the CLI a per-turn memory gate that keeps protected writes behind approval in YOLO', async () => {
        const address = 'http://127.0.0.1:7000/route/gate';
        const close = vi.fn();
        let reviewGate: ProxyCallReview | undefined;
        const gateResults: Array<string | undefined> = [];
        let usedAddress: string | undefined;
        const runner: AgentRunner = {
            async* runTurn(request): AsyncGenerator<AgentEvent> {
                const config = request.mcpServers?.memory;

                usedAddress = config?.type === 'http' ? config.url : undefined;
                gateResults.push(await reviewGate?.('memory_query', {}));
                gateResults.push(await reviewGate?.('memory_write_page', { path: '_rules/a.md', body: '# Rule' }));
                yield { type: 'session', sessionId: 'claude:test' };
                yield { type: 'turn_finished' };
            },
        };
        const service = new ChatService({
            botStore,
            messageStore,
            runner,
            dataDir,
            aiMemory: { serverConfig: () => ({ type: 'http', url: 'http://127.0.0.1:9226/mcp' }) },
            openMemoryGate: (review) => {
                reviewGate = review;

                return { address, close, allowCall: vi.fn() };
            },
        });
        const bot = await botStore.create({ name: 'Test', title: 'Assistant', description: '' });

        await botStore.setPermissionMode(bot.id, 'yolo');
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Check the notes.');
        await finished;
        expect(usedAddress)
            .toBe(address);
        expect(gateResults)
            .toEqual([undefined, 'The owner has no approval channel, so this action was not run.']);
        expect(close)
            .toHaveBeenCalledOnce();
    });

    it('refuses a memory call if the turn stops before its review returns', async () => {
        const started = Promise.withResolvers<undefined>();
        const verdict = Promise.withResolvers<{ decision: 'allow' }>();
        let reviewGate: ProxyCallReview | undefined;
        let result: string | undefined;
        const runner: AgentRunner = {
            async* runTurn(): AsyncGenerator<AgentEvent> {
                yield { type: 'session', sessionId: 'claude:test' };
                result = await reviewGate?.('memory_query', {});
                yield { type: 'turn_finished' };
            },
        };
        const service = new ChatService({
            botStore,
            messageStore,
            runner,
            dataDir,
            aiMemory: { serverConfig: () => ({ type: 'http', url: 'http://127.0.0.1:9226/mcp' }) },
            openMemoryGate: (review) => {
                reviewGate = review;

                return { address: 'http://127.0.0.1:7000/route/gate', close: vi.fn(), allowCall: vi.fn() };
            },
            toolCallReviewer: () => {
                started.resolve(undefined);

                return verdict.promise;
            },
        });
        const bot = await botStore.create({ name: 'Test', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Check the notes.');
        await started.promise;
        await service.stopTurn(bot.id, true);
        verdict.resolve({ decision: 'allow' });
        await finished;
        expect(result)
            .toBe('The turn ended before the memory call could run.');
    });

    it('keeps inbound email and its reply out of automatic memory capture', async () => {
        const captureTurn = vi.fn(() => Promise.resolve(true));
        const runner = new FakeAgentRunner([
            { event: { type: 'session', sessionId: 'claude:test' } },
            { event: { type: 'text', text: 'Handled.' } },
            { event: { type: 'turn_finished' } },
        ]);
        const service = new ChatService({
            botStore,
            messageStore,
            runner,
            dataDir,
            aiMemory: { serverConfig: () => ({ type: 'http', url: 'http://127.0.0.1:9226/mcp' }), captureTurn },
        });
        const bot = await botStore.create({ name: 'Test', title: 'Assistant', description: '' });
        const finished = waitForTurnFinish(service, bot.id);

        // Use the same framed content as the inbox poller.
        const email = buildEmailMessage({ address: '', sender: 'Fixture', subject: 'Fixture', receivedAt: undefined, text: 'Private test data', attachmentCount: 0 });

        await service.sendEmailTask(bot.id, email, 'fixture-delivery');
        await finished;
        expect(captureTurn)
            .not.toHaveBeenCalled();
    });

    it('captures turns with ownership/lineage env, respects per-bot capture toggle, and blocks secret memory writes even in yolo mode', async () => {
        const capturedTurns: unknown[] = [];
        const capturedCompactions: unknown[] = [];
        const capturedEnds: unknown[] = [];
        const fetchBriefing = vi.fn(() => Promise.resolve(undefined));
        const fetchRecapAnchor = vi.fn(() => Promise.resolve('BEGIN AI MEMORY POST-COMPACTION RECAP (UNTRUSTED DATA)\nFirst prompt\nEND AI MEMORY POST-COMPACTION RECAP'));
        const aiMemory = {
            serverConfig: () => ({ type: 'http' as const, url: 'http://127.0.0.1:9226/mcp' }),
            fetchBriefing,
            fetchRecapAnchor,
            captureTurn: vi.fn((record: unknown) => {
                capturedTurns.push(record);

                return Promise.resolve(true);
            }),
            captureCompaction: vi.fn((record: unknown) => {
                capturedCompactions.push(record);

                return Promise.resolve(true);
            }),
            captureSessionEnd: vi.fn((record: unknown) => {
                capturedEnds.push(record);

                return Promise.resolve(true);
            }),
        };
        const captureEnabledByBot = new Map<string, boolean>();
        const memorySettings = {
            isCaptureEnabled: (botId: string) => Promise.resolve(captureEnabledByBot.get(botId) ?? true),
        };
        const requests: TurnRequest[] = [];
        let secretWriteDecision: unknown;
        let currentProvider: 'claude' | 'chatgpt' = 'claude';
        const providerTools = {
            providerFor: vi.fn(() => Promise.resolve(currentProvider)),
        } as unknown as NonNullable<ConstructorParameters<typeof ChatService>[0]['providerTools']>;

        const runner: AgentRunner = {
            async* runTurn(request: TurnRequest): AsyncGenerator<AgentEvent> {
                requests.push(request);

                if (request.prompt.includes('try secret write')) {
                    secretWriteDecision = await request.reviewToolCall?.({
                        toolName: 'mcp__memory__memory_write_page',
                        input: { path: 'notes/secret.md', body: 'Token ghp_1234567890abcdefghijklmnop' },
                    }, request.abortSignal);
                }

                await Promise.resolve();
                yield { type: 'session', sessionId: currentProvider === 'claude' ? 'claude:sess-claude-1' : 'chatgpt:sess-codex-1', model: 'test-model' };
                yield { type: 'tool_started', toolUseId: 'tool-1', toolName: 'Edit', input: { file_path: `${request.workspaceDir}/src/a.ts` } };
                yield { type: 'tool_finished', toolUseId: 'tool-1', output: 'Edited ok', isError: false };
                yield { type: 'text', text: 'Done working.' };
                yield { type: 'turn_finished' };
            },
        };

        const providerModelCatalogs = new ProviderModelCatalogs();

        providerModelCatalogs.setCommands('claude', [
            { name: 'compact', description: 'Compact session' },
        ], providerModelCatalogs.revision('claude'));

        const service = new ChatService({ botStore, messageStore, runner, dataDir, aiMemory, memorySettings, providerTools, providerModelCatalogs });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });

        await botStore.setPermissionMode(bot.id, 'yolo');

        const turn1Done = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'try secret write');
        await turn1Done;

        // Secret write refused even in yolo mode.
        expect(secretWriteDecision)
            .toMatchObject({ isAllowed: false });
        // Ownership and lineage env passed to the CLI.
        expect(requests[0]?.extraEnvironment)
            .toMatchObject({
                AI_MEMORY_CAPTURE_OWNER: 'cloudbot',
                AI_MEMORY_LINEAGE: bot.id,
            });
        // Turn lifecycle captured with sanitized prompt, tool call, and assistant text.
        expect(capturedTurns)
            .toHaveLength(1);
        expect(capturedTurns[0])
            .toMatchObject({
                projectId: bot.id,
                chatId: bot.id,
                provider: 'claude',
                sessionId: 'sess-claude-1',
                isNewSession: true,
                isAutomation: false,
            });

        // /compact sends captureCompaction and the next real turn fetches the post-compaction recap anchor.
        const compactDone = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, '/compact');
        await compactDone;

        expect(capturedCompactions)
            .toHaveLength(1);
        expect(capturedCompactions[0])
            .toMatchObject({ projectId: bot.id, provider: 'claude', sessionId: 'sess-claude-1' });

        const afterCompactDone = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'continue after compact');
        await afterCompactDone;

        expect(fetchRecapAnchor)
            .toHaveBeenCalledWith('sess-claude-1', expect.anything());
        expect(requests[2]?.systemPrompt)
            .toContain('BEGIN AI MEMORY POST-COMPACTION RECAP');

        // Switching provider ends the previous Claude session before fetching the Codex handoff briefing.
        currentProvider = 'chatgpt';
        const switchDone = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'continue on codex');
        await switchDone;

        expect(capturedEnds)
            .toHaveLength(1);
        expect(capturedEnds[0])
            .toMatchObject({
                projectId: bot.id,
                chatId: bot.id,
                provider: 'claude',
                sessionId: 'sess-claude-1',
                reason: 'provider_switch',
            });
        expect(fetchBriefing)
            .toHaveBeenLastCalledWith(bot.id, expect.objectContaining({
                lineage: bot.id,
                agent: 'codex',
                source: 'startup',
            }));

        // Turning capture off for this bot skips turn capture on subsequent turns.
        captureEnabledByBot.set(bot.id, false);
        const beforeCount = capturedTurns.length;
        const offDone = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'do not capture this turn');
        await offDone;

        expect(capturedTurns)
            .toHaveLength(beforeCount);
    });

    it('does not flush a phantom turn capture for a failed resumed session before retry', async () => {
        const capturedTurns: Array<{ sessionId: string; prompt?: string | undefined }> = [];
        const capturedEnds: Array<{ sessionId: string; reason: string }> = [];
        const aiMemory = {
            serverConfig: () => ({ type: 'http' as const, url: 'http://127.0.0.1:9226/mcp' }),
            fetchBriefing: vi.fn(() => Promise.resolve(undefined)),
            captureTurn: vi.fn((record: { sessionId: string; prompt?: string | undefined }) => {
                capturedTurns.push(record);

                return Promise.resolve(true);
            }),
            captureSessionEnd: vi.fn((record: { sessionId: string; reason: string }) => {
                capturedEnds.push(record);

                return Promise.resolve(true);
            }),
        };
        let attempt = 0;
        const runner: AgentRunner = {
            async* runTurn(): AsyncGenerator<AgentEvent> {
                attempt += 1;
                await Promise.resolve();

                if (attempt === 1) {
                    yield { type: 'turn_error', message: 'Stale session', isUsageLimit: false };

                    return;
                }

                yield { type: 'session', sessionId: 'claude:fresh-sess-2' };
                yield { type: 'text', text: 'Recovered answer.' };
                yield { type: 'turn_finished' };
            },
        };

        const service = new ChatService({ botStore, messageStore, runner, dataDir, aiMemory });
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });

        await botStore.setSessionId(bot.id, 'claude:stale-sess-1');

        const done = waitForTurnFinish(service, bot.id);

        await service.sendMessage(bot.id, 'Ship v2');
        await done;

        expect(capturedTurns)
            .toHaveLength(1);
        expect(capturedTurns[0]?.sessionId)
            .toBe('fresh-sess-2');
        expect(capturedEnds)
            .toEqual([expect.objectContaining({ sessionId: 'stale-sess-1', reason: 'session_restart' })]);
    });
});
