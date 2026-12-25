import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentEvent } from '../agent/AgentEvent.ts';
import type { AgentRunner, TurnMessage, TurnRequest } from '../agent/AgentRunner.ts';
import type { ProviderToolDependencies } from '../providers/createProviderTools.ts';
import { BotStore } from '../store/BotStore.ts';
import { MessageStore } from '../store/MessageStore.ts';
import type { OpenedDatabase } from '../store/openDatabase.ts';
import { openDatabase } from '../store/openDatabase.ts';
import type { ChatEvent } from '../../shared/chatTypes.ts';
import { ChatService } from './ChatService.ts';

// Same delay as IDLE_COMPACT_DELAY_MS in ChatService, so a test can wait exactly until the compaction is due.
const COMPACT_DELAY_MS = 4 * 60 * 1000;
// Same threshold as IDLE_COMPACT_MIN_CONTEXT_TOKENS in ChatService.
const LARGE_CONTEXT_TOKENS = 40_000;
const QUIET_REPLY = 'NOTHING_TO_REPORT';
const FLUSH_REPLY: AgentEvent[] = [{ type: 'text', text: QUIET_REPLY }, { type: 'turn_finished' }];

// Resolves when the next turn of the bot ends. Subscribe before the turn can end.
function waitForTurnEnd(service: ChatService, botId: string): Promise<void> {
    return new Promise((resolve) => {
        const unsubscribe = service.subscribe(botId, (event: ChatEvent) => {
            if (event.type === 'turn' && !event.isRunning) {
                unsubscribe();
                resolve();
            }
        });
    });
}

// A replay has nothing to await. Plain generators keep the runner free of timers, so fake timers never hold a turn.
// eslint-disable-next-line @typescript-eslint/require-await
async function* replayEvents(events: AgentEvent[]): AsyncGenerator<AgentEvent> {
    yield* events;
}

function replyEvents(text: string, contextTokens?: number): AgentEvent[] {
    return [
        { type: 'session', sessionId: 'session-1' },
        { type: 'text', text },
        contextTokens === undefined ? { type: 'turn_finished' } : { type: 'turn_finished', contextTokens },
    ];
}

// Each turn replays the next script. A compaction is recorded apart from the turns, and its test can fail it or look at the bot first.
class IdleRunner implements AgentRunner {
    readonly receivedRequests: TurnRequest[] = [];
    readonly compactRequests: TurnRequest[] = [];
    compactError: Error | undefined = undefined;
    onCompact: (() => void) | undefined = undefined;
    private readonly scripts: AgentEvent[][];

    constructor(scripts: AgentEvent[][]) {
        this.scripts = scripts;
    }

    runTurn(request: TurnRequest): AsyncIterable<AgentEvent> {
        const script = this.scripts[this.receivedRequests.length] ?? [];

        this.receivedRequests.push(request);

        return replayEvents(script);
    }

    compactSession(request: TurnRequest): Promise<void> {
        this.compactRequests.push(request);
        this.onCompact?.();

        if (this.compactError !== undefined) {
            return Promise.reject(this.compactError);
        }

        return Promise.resolve();
    }
}

function createLiveRunner(options: { deferOnRead?: boolean } = {}): { runner: AgentRunner; delivered: TurnMessage[]; pushEvent: (event: AgentEvent) => void; close: () => void } {
    const delivered: TurnMessage[] = [];
    const queuedEvents: AgentEvent[] = [];
    let wake: (() => void) | undefined;
    let isClosed = false;
    const notify = (): void => {
        const currentWake = wake;

        wake = undefined;
        currentWake?.();
    };
    const pushEvent = (event: AgentEvent): void => {
        queuedEvents.push(event);
        notify();
    };
    const close = (): void => {
        isClosed = true;
        notify();
    };
    const nextEvent = async (): Promise<IteratorResult<AgentEvent>> => {
        const queued = queuedEvents.shift();

        if (queued !== undefined) {
            return { value: queued, done: false };
        }

        if (isClosed) {
            return { value: undefined, done: true };
        }

        await new Promise<void>((resolve) => {
            wake = resolve;
        });

        return nextEvent();
    };
    const runner: AgentRunner = {
        runTurn(request: TurnRequest): AsyncIterable<AgentEvent> {
            const inbox = request.inbox;

            if (inbox !== undefined) {
                inbox.takesCommands = true;
                inbox.deliver = (message: TurnMessage): boolean => {
                    delivered.push(message);

                    if (options.deferOnRead !== true) {
                        message.onRead?.();
                    }

                    return true;
                };
                inbox.onOpen?.();
            }

            return {
                [Symbol.asyncIterator]: () => ({ next: nextEvent }),
            };
        },
    };

    return { runner, delivered, pushEvent, close };
}

describe('ChatService idle compaction', () => {
    let dataDir: string;
    let opened: OpenedDatabase;
    let botStore: BotStore;
    let messageStore: MessageStore;
    let services: ChatService[];

    beforeEach(async () => {
        dataDir = await mkdtemp(join(tmpdir(), 'cloudbot-idle-compact-'));
        opened = await openDatabase(':memory:');
        botStore = new BotStore(opened.db);
        messageStore = new MessageStore(opened.db);
        services = [];
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });

    afterEach(async () => {
        services.forEach((service) => {
            service.dispose();
        });
        vi.useRealTimers();
        vi.restoreAllMocks();
        opened.close();
        await rm(dataDir, { recursive: true, force: true });
    });

    function createService(runner: IdleRunner, providerTools?: ProviderToolDependencies): ChatService {
        const service = new ChatService({ botStore, messageStore, runner, dataDir, providerTools });

        services.push(service);

        return service;
    }

    async function sendAndWait(service: ChatService, botId: string, text: string): Promise<void> {
        const finished = waitForTurnEnd(service, botId);

        await service.sendMessage(botId, text);
        await finished;
    }

    // Moves the clock and waits for the turn that the clock started, which is the memory flush.
    async function advanceAndWaitForTurn(service: ChatService, botId: string, ms: number): Promise<void> {
        const finished = waitForTurnEnd(service, botId);

        await vi.advanceTimersByTimeAsync(ms);
        await finished;
    }

    it('runs a quiet memory flush, then compacts the session while the bot is busy', async () => {
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const runner = new IdleRunner([replyEvents('Done.', LARGE_CONTEXT_TOKENS), FLUSH_REPLY]);
        const service = createService(runner);
        const busyDuringCompaction: boolean[] = [];

        runner.onCompact = () => {
            busyDuringCompaction.push(service.isBusy(bot.id));
        };

        await sendAndWait(service, bot.id, 'Hello');
        await advanceAndWaitForTurn(service, bot.id, COMPACT_DELAY_MS);

        const flushRequest = runner.receivedRequests[1];

        expect(flushRequest?.prompt)
            .toContain(QUIET_REPLY);
        expect(flushRequest?.prompt)
            .toContain('MEMORY.md');
        expect(flushRequest?.sessionId)
            .toBe('session-1');
        expect(runner.compactRequests.map(request => request.sessionId))
            .toEqual(['session-1']);
        expect(busyDuringCompaction)
            .toEqual([true]);

        const stored = await messageStore.listByBot(bot.id, { limit: 10 });

        expect(stored)
            .toHaveLength(2);
        expect(stored.map(message => message.role))
            .toEqual(expect.arrayContaining(['user', 'assistant']));
    });

    it('does not flush a session under 40k tokens', async () => {
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const runner = new IdleRunner([replyEvents('Done.', LARGE_CONTEXT_TOKENS - 1)]);
        const service = createService(runner);

        await sendAndWait(service, bot.id, 'Hello');
        await vi.advanceTimersByTimeAsync(COMPACT_DELAY_MS);

        expect(runner.receivedRequests)
            .toHaveLength(1);
        expect(runner.compactRequests)
            .toHaveLength(0);
    });

    it('cancels the compaction when a new message arrives before the delay ends', async () => {
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const runner = new IdleRunner([replyEvents('Done.', LARGE_CONTEXT_TOKENS), replyEvents('Sure.')]);
        const service = createService(runner);

        await sendAndWait(service, bot.id, 'Hello');
        await vi.advanceTimersByTimeAsync(3 * 60 * 1000);
        await sendAndWait(service, bot.id, 'Again');
        await vi.advanceTimersByTimeAsync(COMPACT_DELAY_MS);

        expect(runner.receivedRequests)
            .toHaveLength(2);
        expect(runner.compactRequests)
            .toHaveLength(0);
    });

    it('skips the compaction for a provider without a compact command', async () => {
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const runner = new IdleRunner([replyEvents('Done.', LARGE_CONTEXT_TOKENS)]);
        const providerTools: ProviderToolDependencies = {
            available: ['gemini'],
            connected: () => Promise.resolve(['gemini']),
            providerFor: () => Promise.resolve('gemini'),
            setProvider: () => Promise.resolve(),
            offerProviders: () => Promise.resolve(),
        };
        const service = createService(runner, providerTools);

        await sendAndWait(service, bot.id, 'Hello');
        await vi.advanceTimersByTimeAsync(COMPACT_DELAY_MS);

        expect(runner.receivedRequests)
            .toHaveLength(1);
        expect(runner.compactRequests)
            .toHaveLength(0);
    });

    it('logs a failed compaction and shows nothing in the chat', async () => {
        const consoleError = vi.spyOn(console, 'error')
            .mockImplementation(() => undefined);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const runner = new IdleRunner([replyEvents('Done.', LARGE_CONTEXT_TOKENS), FLUSH_REPLY]);
        const service = createService(runner);
        const refusal = new Error('The CLI refused the compaction.');

        runner.compactError = refusal;

        await sendAndWait(service, bot.id, 'Hello');
        await advanceAndWaitForTurn(service, bot.id, COMPACT_DELAY_MS);

        expect(consoleError)
            .toHaveBeenCalledWith('Could not compact the session of a bot.', refusal);

        const stored = await messageStore.listByBot(bot.id, { limit: 10 });

        expect(stored.map(message => message.role))
            .toEqual(expect.arrayContaining(['user', 'assistant']));
        expect(stored)
            .toHaveLength(2);
    });

    it('skips the compaction when the memory flush hits a usage limit', async () => {
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const limitedFlush: AgentEvent[] = [
            { type: 'rate_limit', status: 'rejected' },
            { type: 'turn_error', message: 'You\'ve hit your limit', isUsageLimit: true },
        ];
        const runner = new IdleRunner([replyEvents('Done.', LARGE_CONTEXT_TOKENS), limitedFlush]);
        const service = createService(runner);

        await sendAndWait(service, bot.id, 'Hello');
        await advanceAndWaitForTurn(service, bot.id, COMPACT_DELAY_MS);

        expect(runner.compactRequests)
            .toHaveLength(0);

        const stored = await messageStore.listByBot(bot.id, { limit: 10 });

        expect(stored)
            .toHaveLength(2);
        expect(stored.map(message => message.role))
            .toEqual(expect.arrayContaining(['user', 'assistant']));
    });

    it('compacts a live persistent session after the idle delay without stopping running background subagents', async () => {
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const subagent = { id: 'sub-1', description: 'Long research', startedAt: 1, isInBackground: true };
        const live = createLiveRunner();
        const service = new ChatService({ botStore, messageStore, runner: live.runner, dataDir });

        services.push(service);
        await service.sendMessage(bot.id, 'Start working');

        live.pushEvent({ type: 'session', sessionId: 'session-live' });
        live.pushEvent({ type: 'text', text: 'Working in the background.' });
        live.pushEvent({ type: 'turn_finished', contextTokens: 276_000, contextWindow: 400_000 });
        live.pushEvent({ type: 'background_work', tasks: [], subagents: [subagent], isReplying: false });

        await vi.waitFor(() => {
            expect(service.readTurnState(bot.id).contextUsage)
                .toEqual({ usedTokens: 276_000, windowTokens: 400_000 });
        });

        // A CLI-internal reply (e.g. task notification or cron) before the idle delay resets the timer.
        await vi.advanceTimersByTimeAsync(3 * 60 * 1000);
        live.pushEvent({ type: 'background_work', tasks: [], subagents: [subagent], isReplying: true });
        live.pushEvent({ type: 'text', text: 'Subagent progress.' });
        live.pushEvent({ type: 'turn_finished', contextTokens: 280_000, contextWindow: 400_000 });
        live.pushEvent({ type: 'background_work', tasks: [], subagents: [subagent], isReplying: false });

        await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
        expect(live.delivered)
            .toHaveLength(0);

        // Once idle for the full 4-minute delay, /compact is delivered in place while subagents keep running.
        await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
        expect(live.delivered)
            .toHaveLength(1);
        expect(live.delivered[0])
            .toMatchObject({ text: '/compact', startsReply: true });
        expect(service.readTurnState(bot.id).subagents)
            .toEqual([subagent]);

        // Compaction completes silently, clears stale context usage, and does not re-trigger another compaction.
        live.pushEvent({ type: 'background_work', tasks: [], subagents: [subagent], isReplying: true });
        live.pushEvent({ type: 'text', text: 'Compacted.' });
        live.pushEvent({ type: 'turn_finished' });
        live.pushEvent({ type: 'background_work', tasks: [], subagents: [subagent], isReplying: false });

        await vi.waitFor(() => {
            expect(service.readTurnState(bot.id).contextUsage)
                .toBeUndefined();
        });
        expect(service.readTurnState(bot.id).subagents)
            .toEqual([subagent]);

        await vi.advanceTimersByTimeAsync(COMPACT_DELAY_MS);
        expect(live.delivered)
            .toHaveLength(1);

        const stored = await messageStore.listByBot(bot.id, { limit: 10 });
        const storedTexts = stored.map(message => (message.content as { text?: string }).text);

        expect(storedTexts)
            .not.toContain('Compacted.');

        const ended = waitForTurnEnd(service, bot.id);

        live.close();
        await ended;
    });

    it('logs a failed live compaction without showing an error in chat or losing background subagents', async () => {
        const consoleError = vi.spyOn(console, 'error')
            .mockImplementation(() => undefined);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const subagent = { id: 'sub-1', description: 'Long research', startedAt: 1, isInBackground: true };
        const live = createLiveRunner();
        const service = new ChatService({ botStore, messageStore, runner: live.runner, dataDir });

        services.push(service);
        await service.sendMessage(bot.id, 'Start working');

        live.pushEvent({ type: 'session', sessionId: 'session-live' });
        live.pushEvent({ type: 'text', text: 'Working.' });
        live.pushEvent({ type: 'turn_finished', contextTokens: 276_000, contextWindow: 400_000 });
        live.pushEvent({ type: 'background_work', tasks: [], subagents: [subagent], isReplying: false });

        await vi.waitFor(() => {
            expect(service.readTurnState(bot.id).contextUsage)
                .toEqual({ usedTokens: 276_000, windowTokens: 400_000 });
            expect(service.readTurnState(bot.id).isRunning)
                .toBe(false);
        });

        await vi.advanceTimersByTimeAsync(COMPACT_DELAY_MS);
        expect(live.delivered)
            .toHaveLength(1);

        live.pushEvent({ type: 'background_work', tasks: [], subagents: [subagent], isReplying: true });
        live.pushEvent({ type: 'turn_error', message: 'Compaction refused', isUsageLimit: false });
        live.pushEvent({ type: 'background_work', tasks: [], subagents: [subagent], isReplying: false });

        await vi.waitFor(() => {
            expect(consoleError)
                .toHaveBeenCalledWith('Could not compact the session of a bot.', expect.any(Error));
        });
        expect(service.readTurnState(bot.id).subagents)
            .toEqual([subagent]);

        const stored = await messageStore.listByBot(bot.id, { limit: 10 });
        const storedTexts = stored.map(message => (message.content as { text?: string }).text);

        expect(storedTexts)
            .not.toContain('Compaction refused');

        const ended = waitForTurnEnd(service, bot.id);

        live.close();
        await ended;
    });

    it('keeps notifications and later idle compaction working after a live compact that never flips isReplying', async () => {
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const subagent = { id: 'sub-1', description: 'Long research', startedAt: 1, isInBackground: true };
        const live = createLiveRunner();
        const notices: string[] = [];
        const service = new ChatService({
            botStore,
            messageStore,
            runner: live.runner,
            dataDir,
            notifyOwner: (notice) => {
                notices.push(notice.body ?? '');

                return Promise.resolve();
            },
        });

        services.push(service);
        await service.sendMessage(bot.id, 'Start working');

        live.pushEvent({ type: 'session', sessionId: 'session-live' });
        live.pushEvent({ type: 'text', text: 'First reply.' });
        live.pushEvent({ type: 'turn_finished', contextTokens: 276_000, contextWindow: 400_000 });
        live.pushEvent({ type: 'background_work', tasks: [], subagents: [subagent], isReplying: false });

        await vi.waitFor(() => {
            expect(notices)
                .toHaveLength(1);
        });

        await vi.advanceTimersByTimeAsync(COMPACT_DELAY_MS);
        expect(live.delivered)
            .toHaveLength(1);

        // Claude CLI /compact can emit compact_boundary + result without flipping isReplying to true.
        live.pushEvent({ type: 'turn_finished' });

        await vi.waitFor(() => {
            expect(service.readTurnState(bot.id).contextUsage)
                .toBeUndefined();
        });

        // A later real reply must still notify the owner and arm idle compaction again.
        live.pushEvent({ type: 'background_work', tasks: [], subagents: [subagent], isReplying: true });
        live.pushEvent({ type: 'text', text: 'Real update.' });
        live.pushEvent({ type: 'turn_finished', contextTokens: 120_000, contextWindow: 400_000 });
        live.pushEvent({ type: 'background_work', tasks: [], subagents: [subagent], isReplying: false });

        await vi.waitFor(() => {
            expect(notices)
                .toHaveLength(2);
        });

        await vi.advanceTimersByTimeAsync(COMPACT_DELAY_MS);
        expect(live.delivered)
            .toHaveLength(2);

        const ended = waitForTurnEnd(service, bot.id);

        live.close();
        await ended;
    });

    it('does not trigger a usage-limit wait on the chat turn when silent live compaction hits a limit', async () => {
        const consoleError = vi.spyOn(console, 'error')
            .mockImplementation(() => undefined);
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const subagent = { id: 'sub-1', description: 'Long research', startedAt: 1, isInBackground: true };
        const live = createLiveRunner();
        const service = new ChatService({ botStore, messageStore, runner: live.runner, dataDir });

        services.push(service);
        await service.sendMessage(bot.id, 'Start working');

        live.pushEvent({ type: 'session', sessionId: 'session-live' });
        live.pushEvent({ type: 'text', text: 'Working.' });
        live.pushEvent({ type: 'turn_finished', contextTokens: 276_000, contextWindow: 400_000 });
        live.pushEvent({ type: 'background_work', tasks: [], subagents: [subagent], isReplying: false });

        await vi.waitFor(() => {
            expect(service.readTurnState(bot.id).isRunning)
                .toBe(false);
        });

        await vi.advanceTimersByTimeAsync(COMPACT_DELAY_MS);
        expect(live.delivered)
            .toHaveLength(1);

        live.pushEvent({ type: 'rate_limit', status: 'rejected', resetsAt: Date.now() + 60_000 });
        live.pushEvent({ type: 'turn_error', message: 'You hit the limit', isUsageLimit: true, resetsAt: Date.now() + 60_000 });

        await vi.waitFor(() => {
            expect(consoleError)
                .toHaveBeenCalledWith('Could not compact the session of a bot.', expect.any(Error));
        });

        const ended = waitForTurnEnd(service, bot.id);

        live.close();
        await ended;

        const stored = await messageStore.listByBot(bot.id, { limit: 10 });
        const storedTexts = stored.map(message => (message.content as { text?: string }).text ?? '');

        expect(storedTexts.some(text => text.includes('usage limit')))
            .toBe(false);
    });

    it('preserves an already-starting internal reply ahead of queued /compact and delivers owner messages after /compact finishes', async () => {
        const bot = await botStore.create({ name: 'Ana', title: 'Assistant', description: '' });
        const subagent = { id: 'sub-1', description: 'Long research', startedAt: 1, isInBackground: true };
        const live = createLiveRunner({ deferOnRead: true });
        const service = new ChatService({ botStore, messageStore, runner: live.runner, dataDir });

        services.push(service);
        await service.sendMessage(bot.id, 'Start working');

        live.pushEvent({ type: 'session', sessionId: 'session-live' });
        live.pushEvent({ type: 'text', text: 'Working.' });
        live.pushEvent({ type: 'turn_finished', contextTokens: 276_000, contextWindow: 400_000 });
        live.pushEvent({ type: 'background_work', tasks: [], subagents: [subagent], isReplying: false });

        await vi.waitFor(() => {
            expect(service.readTurnState(bot.id).isRunning)
                .toBe(false);
        });

        await vi.advanceTimersByTimeAsync(COMPACT_DELAY_MS);
        expect(live.delivered)
            .toHaveLength(1);

        // An internal reply finishes BEFORE /compact's onRead fires: its text must still be saved in chat.
        live.pushEvent({ type: 'background_work', tasks: [], subagents: [subagent], isReplying: true });
        live.pushEvent({ type: 'text', text: 'Subagent finished.' });
        live.pushEvent({ type: 'turn_finished', contextTokens: 280_000, contextWindow: 400_000 });
        live.pushEvent({ type: 'background_work', tasks: [], subagents: [subagent], isReplying: false });

        await vi.waitFor(async () => {
            const messages = await messageStore.listByBot(bot.id, { limit: 10 });
            const texts = messages.map(message => (message.content as { text?: string }).text);

            expect(texts)
                .toContain('Subagent finished.');
        });

        // Now CLI reads /compact and the owner sends a message while /compact runs.
        live.delivered[0]?.onRead?.();
        await service.sendMessage(bot.id, 'Follow up');

        // The owner message waits until /compact ends.
        expect(live.delivered)
            .toHaveLength(1);

        live.pushEvent({ type: 'text', text: 'Compacted summary.' });
        live.pushEvent({ type: 'turn_finished' });

        await vi.waitFor(() => {
            expect(live.delivered)
                .toHaveLength(2);
        });
        expect(live.delivered[1]?.text)
            .toContain('Follow up');

        const ended = waitForTurnEnd(service, bot.id);

        live.close();
        await ended;
    });
});
