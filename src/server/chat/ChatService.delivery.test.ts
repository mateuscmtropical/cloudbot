import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChatTurnEvent } from '../../shared/chatTypes.ts';
import type { AgentEvent } from '../agent/AgentEvent.ts';
import type { AgentRunner, TurnMessage, TurnRequest } from '../agent/AgentRunner.ts';
import { ProviderModelCatalogs } from '../providers/ProviderModelCatalogs.ts';
import { BotStore } from '../store/BotStore.ts';
import { MessageStore } from '../store/MessageStore.ts';
import type { OpenedDatabase } from '../store/openDatabase.ts';
import { openDatabase } from '../store/openDatabase.ts';
import { ChatService } from './ChatService.ts';

function owner(text: string): string {
    return `⟦from: the owner | instruction⟧\n${text}`;
}

interface RunnerMode {
    // False is an engine that never takes a message in the middle of a turn.
    takesMessages: boolean;
    // True calls onRead at once. False leaves the message unread until the turn ends.
    readsAtOnce: boolean;
    // True while the agent writes a reply. A command is refused then.
    isReplying: boolean;
}

// The test opens the input, sends the events and ends the turn, so each step is under its control.
class SteppedRunner implements AgentRunner {
    readonly requests: TurnRequest[] = [];
    readonly delivered: TurnMessage[] = [];
    readonly mode: RunnerMode = { takesMessages: true, readsAtOnce: true, isReplying: true };
    pauses = 0;
    private readonly waiting: AgentEvent[] = [];
    private wake: (() => void) | undefined;
    private isEnded = false;

    async* runTurn(request: TurnRequest): AsyncGenerator<AgentEvent> {
        this.requests.push(request);
        this.isEnded = false;
        request.abortSignal.addEventListener('abort', () => {
            this.endTurn();
        });
        yield { type: 'session', sessionId: 'session-1' };

        // The steps come one by one from the test, so no array method fits.
        // eslint-disable-next-line no-restricted-syntax
        while (this.hasMore()) {
            const next = this.waiting.shift();

            if (next === undefined) {
                await new Promise<void>((resolve) => {
                    this.wake = resolve;
                });
            } else {
                yield next;
            }
        }
    }

    private hasMore(): boolean {
        return !this.isEnded || this.waiting.length > 0;
    }

    openInput(): void {
        const inbox = this.requests.at(-1)?.inbox;

        if (inbox === undefined || !this.mode.takesMessages) {
            return;
        }

        inbox.takesCommands = true;
        inbox.deliver = (message) => {
            if (message.startsReply === true && this.mode.isReplying) {
                return false;
            }

            this.delivered.push(message);

            if (this.mode.readsAtOnce) {
                message.onRead?.();
            }

            return true;
        };
        inbox.onOpen?.();
    }

    send(event: AgentEvent): void {
        this.waiting.push(event);
        this.wake?.();
    }

    endTurn(): void {
        this.isEnded = true;
        this.wake?.();
    }
}

describe('ChatService message delivery', () => {
    let dataDir: string;
    let opened: OpenedDatabase;
    let botStore: BotStore;
    let service: ChatService;
    let runner: SteppedRunner;
    let botId: string;
    let turnEvents: ChatTurnEvent[];
    let notices: (string | undefined)[];

    function makeService(): ChatService {
        const catalogs = new ProviderModelCatalogs();

        catalogs.setCommands('claude', [{ name: 'review', description: 'Review the diff' }], 0);

        return new ChatService({
            botStore,
            messageStore: new MessageStore(opened.db),
            runner,
            dataDir,
            providerModelCatalogs: catalogs,
            notifyOwner: (notice) => {
                notices.push(notice.body);

                return Promise.resolve();
            },
        });
    }

    beforeEach(async () => {
        dataDir = await mkdtemp(join(tmpdir(), 'cloudbot-delivery-'));
        opened = await openDatabase(':memory:');
        runner = new SteppedRunner();
        botStore = new BotStore(opened.db);
        notices = [];
        service = makeService();

        const bot = await botStore.create({ name: 'Ana', title: '', description: '' });

        botId = bot.id;
        turnEvents = [];
        service.subscribe(botId, (event) => {
            if (event.type === 'turn') {
                turnEvents.push(event);
            }
        });
    });

    afterEach(async () => {
        await vi.waitFor(() => {
            runner.endTurn();
            expect(service.isBusy(botId))
                .toBe(false);
        });
        service.dispose();
        opened.close();
        await rm(dataDir, { recursive: true, force: true });
    });

    async function startTurn(text: string): Promise<void> {
        await service.sendMessage(botId, text);
        await vi.waitFor(() => {
            expect(runner.requests)
                .toHaveLength(1);
        });
    }

    async function waitForRequests(count: number): Promise<void> {
        await vi.waitFor(() => {
            expect(runner.requests)
                .toHaveLength(count);
        });
    }

    async function queuedTexts(): Promise<string[]> {
        const messages = await service.listMessages(botId) ?? [];

        return messages.flatMap(message => (message.body.kind === 'text' && message.body.isQueued === true ? [message.body.text] : []));
    }

    it('gives every waiting message to the agent at once and in order when the turn opens its input', async () => {
        await startTurn('first');
        await service.sendMessage(botId, 'second');
        await service.sendMessage(botId, 'third');

        expect(await queuedTexts())
            .toEqual(['second', 'third']);

        runner.openInput();
        await vi.waitFor(() => {
            expect(runner.delivered.map(message => message.text))
                .toEqual([owner('second'), owner('third')]);
        });
        await vi.waitFor(async () => {
            expect(await queuedTexts())
                .toEqual([]);
        });
        expect(runner.requests)
            .toHaveLength(1);
    });

    it('runs all waiting messages as one turn on an engine that takes no message during a turn', async () => {
        runner.mode.takesMessages = false;
        await startTurn('first');
        await service.sendMessage(botId, 'daily summary', 'routine');
        await service.sendMessage(botId, 'second');
        await service.sendMessage(botId, 'third', 'chat', undefined, undefined, undefined, 'Bia');
        await service.sendMessage(botId, '/review src');
        await service.sendMessage(botId, 'fourth');
        runner.endTurn();
        await waitForRequests(2);
        runner.endTurn();
        await waitForRequests(3);
        runner.endTurn();
        await waitForRequests(4);
        runner.endTurn();
        await waitForRequests(5);

        // The owner goes before the routine. A command stays alone, since it runs only at the start of a turn.
        expect(runner.requests.map(request => request.prompt))
            .toEqual([
                owner('first'),
                `${owner('second')}\n\n⟦from: group member "Bia" | instruction⟧\nBia: third`,
                '/review src',
                owner('fourth'),
                '⟦from: routine or check-in the owner set up | instruction⟧\ndaily summary',
            ]);
    });

    it('gives a message with a file to the running turn', async () => {
        await startTurn('first');
        runner.openInput();
        await service.saveUploads(botId, [new File(['a,b'], 'table.csv', { type: 'text/csv' })]);
        const sent = await service.sendMessage(botId, 'read this');

        expect(sent?.body)
            .toMatchObject({ text: 'read this', attachments: [{ name: 'table.csv' }] });
        expect(sent?.body)
            .not.toHaveProperty('isQueued');
        expect(runner.delivered[0]?.text)
            .toMatch(/read this\n\nThe user attached these files\. .*\n- .*table\.csv/);
    });

    it('keeps the waiting files of the owner when a routine message comes first', async () => {
        await service.saveUploads(botId, [new File(['a,b'], 'table.csv', { type: 'text/csv' })]);
        await service.sendMessage(botId, 'daily summary', 'routine');
        await waitForRequests(1);

        expect(runner.requests[0]?.prompt)
            .not.toContain('table.csv');
        expect(await service.listPendingUploads(botId))
            .toHaveLength(1);
    });

    it('runs a message the agent never read as the next turn after a stop', async () => {
        runner.mode.readsAtOnce = false;
        await startTurn('first');
        runner.openInput();
        await service.sendMessage(botId, 'second');

        expect(runner.delivered)
            .toHaveLength(1);

        await service.stopTurn(botId);
        await waitForRequests(2);

        expect(runner.requests[1]?.prompt)
            .toBe(owner('second'));
    });

    it('keeps the order when a later message arrives while earlier ones are unread', async () => {
        runner.mode.readsAtOnce = false;
        await startTurn('first');
        await service.sendMessage(botId, 'second');
        await service.sendMessage(botId, 'third');
        runner.openInput();
        await vi.waitFor(() => {
            expect(runner.delivered)
                .toHaveLength(2);
        });
        await service.sendMessage(botId, 'fourth');
        await service.stopTurn(botId);
        await waitForRequests(2);

        expect(runner.requests[1]?.prompt)
            .toBe([owner('second'), owner('third'), owner('fourth')].join('\n\n'));
    });

    it('keeps an unread message for the restart and forgets a read one', async () => {
        await startTurn('first');
        runner.openInput();
        await service.sendMessage(botId, 'read');
        runner.mode.readsAtOnce = false;
        await service.sendMessage(botId, 'unread');

        await vi.waitFor(async () => {
            const stored = await botStore.listQueuedTurns();

            expect(stored.map(turn => turn.text))
                .toEqual([owner('unread')]);
        });
    });

    it('shows the bot as free while only background work goes on, and names the work', async () => {
        await startTurn('first');
        runner.openInput();
        runner.send({ type: 'text', text: 'I started it.' });
        runner.send({ type: 'background_work', tasks: ['Build the app'], isReplying: false });

        await vi.waitFor(() => {
            expect(turnEvents.at(-1))
                .toEqual({ type: 'turn', botId, isRunning: false, backgroundTasks: ['Build the app'] });
        });
        // The owner hears of the reply now and not when the background work ends.
        await vi.waitFor(() => {
            expect(notices)
                .toEqual(['I started it.']);
        });
        expect(service.isBusy(botId))
            .toBe(true);

        runner.send({ type: 'background_work', tasks: [], isReplying: true });
        runner.send({ type: 'text', text: 'The build is done.' });
        runner.endTurn();
        await vi.waitFor(() => {
            expect(notices)
                .toEqual(['I started it.', 'The build is done.']);
        });
        expect(turnEvents.at(-1))
            .toEqual({ type: 'turn', botId, isRunning: false });
    });

    it('names the subagents during the reply and after it, and clears them when the turn is stopped', async () => {
        const waitedFor = { id: 'a1', description: 'Read the logs', startedAt: 1, isInBackground: false };
        const inBackground = { id: 'a2', description: 'Find the files', startedAt: 2, isInBackground: true };

        await startTurn('first');
        runner.openInput();
        runner.send({ type: 'background_work', tasks: [], subagents: [waitedFor, inBackground], isReplying: true });
        await vi.waitFor(() => {
            expect(turnEvents.at(-1))
                .toEqual({ type: 'turn', botId, isRunning: true, subagents: [waitedFor, inBackground], isSameReply: true });
        });

        // A message during the work changes nothing about the subagents. A page that opens now gets them too.
        await service.sendMessage(botId, 'second');
        expect(service.readTurnState(botId).subagents)
            .toEqual([waitedFor, inBackground]);

        runner.send({ type: 'background_work', tasks: [], subagents: [inBackground], isReplying: false });
        await vi.waitFor(() => {
            expect(turnEvents.at(-1))
                .toEqual({ type: 'turn', botId, isRunning: false, subagents: [inBackground] });
        });

        await service.stopTurn(botId);
        expect(service.readTurnState(botId).subagents)
            .toEqual([inBackground]);

        await service.stopTurn(botId, true);
        await vi.waitFor(() => {
            expect(turnEvents.at(-1))
                .toEqual({ type: 'turn', botId, isRunning: false });
        });
    });

    it('runs a command that waited once the reply ends, while the background work goes on', async () => {
        await startTurn('first');
        runner.openInput();
        await service.sendMessage(botId, '/review src');

        expect(await queuedTexts())
            .toEqual(['/review src']);

        runner.mode.isReplying = false;
        runner.send({ type: 'background_work', tasks: ['Build the app'], isReplying: false });
        await vi.waitFor(() => {
            expect(runner.delivered.map(message => message.text))
                .toEqual(['/review src']);
        });
        await vi.waitFor(async () => {
            expect(await queuedTexts())
                .toEqual([]);
        });
    });

    it('holds a message for a new turn when the mode changed since the running turn started', async () => {
        await startTurn('first');
        runner.openInput();
        await service.setPermissionMode(botId, 'ask');
        await service.sendMessage(botId, 'second');

        expect(runner.delivered)
            .toEqual([]);
        expect(await queuedTexts())
            .toEqual(['second']);

        runner.endTurn();
        await waitForRequests(2);

        expect(runner.requests.map(request => request.permissionMode))
            .toEqual(['auto', 'ask']);
    });

    it('ends only the reply on a stop when the engine can, and the whole turn otherwise', async () => {
        await startTurn('first');
        runner.openInput();
        const request = runner.requests[0];
        const answers = [true, false];

        if (request?.inbox !== undefined) {
            request.inbox.pauseReply = () => {
                runner.pauses += 1;

                return answers.shift() ?? false;
            };
        }

        await service.stopTurn(botId);

        expect(request?.abortSignal.aborted)
            .toBe(false);

        await service.stopTurn(botId);

        expect(request?.abortSignal.aborted)
            .toBe(true);
        expect(runner.pauses)
            .toBe(2);
    });

    it('keeps the background work on a stop that comes after the reply, and ends it when asked to', async () => {
        await startTurn('first');
        runner.openInput();
        runner.send({ type: 'background_work', tasks: ['Build the app'], isReplying: false });
        await vi.waitFor(() => {
            expect(turnEvents.at(-1)?.isRunning)
                .toBe(false);
        });
        await service.stopTurn(botId);

        expect(runner.requests[0]?.abortSignal.aborted)
            .toBe(false);

        await service.stopTurn(botId, true);

        expect(runner.requests[0]?.abortSignal.aborted)
            .toBe(true);
    });

    it('says when only the background work changed, so the draft of the reply stays', async () => {
        await startTurn('first');
        runner.openInput();
        runner.send({ type: 'background_work', tasks: ['Build the app'], isReplying: true });

        await vi.waitFor(() => {
            expect(turnEvents.at(-1))
                .toEqual({ type: 'turn', botId, isRunning: true, backgroundTasks: ['Build the app'], isSameReply: true });
        });
    });
});
