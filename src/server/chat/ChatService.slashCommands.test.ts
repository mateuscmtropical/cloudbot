import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

import type { AgentEvent } from '../agent/AgentEvent.ts';
import type { AgentRunner, TurnRequest } from '../agent/AgentRunner.ts';
import { ProviderModelCatalogs } from '../providers/ProviderModelCatalogs.ts';
import type { ProviderId } from '../providers/providerIds.ts';
import { BotStore } from '../store/BotStore.ts';
import { MessageStore } from '../store/MessageStore.ts';
import type { OpenedDatabase } from '../store/openDatabase.ts';
import { openDatabase } from '../store/openDatabase.ts';
import { SkillStore } from '../store/SkillStore.ts';
import { ChatService } from './ChatService.ts';

// Each turn takes new messages while it runs, like the real engines, and ends when the test says so.
class HeldRunner implements AgentRunner {
    readonly requests: TurnRequest[] = [];
    readonly delivered: string[] = [];
    private readonly ends: (() => void)[] = [];

    async* runTurn(request: TurnRequest): AsyncGenerator<AgentEvent> {
        const ended = new Promise<void>((resolve) => {
            this.ends.push(resolve);
        });

        if (request.inbox !== undefined) {
            request.inbox.deliver = (message) => {
                this.delivered.push(message.text);
                message.onRead?.();

                return true;
            };
        }

        this.requests.push(request);
        yield { type: 'session', sessionId: 'session-1' };
        await ended;
        yield { type: 'text', text: 'Done.' };
        yield { type: 'turn_finished' };
    }

    endTurn(): void {
        this.ends.shift()?.();
    }
}

describe('ChatService slash commands', () => {
    let dataDir: string;
    let opened: OpenedDatabase;
    let service: ChatService;
    let runner: HeldRunner;
    let botId: string;
    let provider: ProviderId;
    let loadCommands: Mock<(provider: ProviderId, waitMs: number) => Promise<void>>;

    beforeEach(async () => {
        dataDir = await mkdtemp(join(tmpdir(), 'cloudbot-slash-'));
        opened = await openDatabase(':memory:');
        provider = 'claude';
        runner = new HeldRunner();

        const botStore = new BotStore(opened.db);
        const skillStore = new SkillStore(opened.db);
        const catalogs = new ProviderModelCatalogs();

        // Kimi has no list until it is asked for one.
        loadCommands = vi.fn((asked: ProviderId) => {
            if (asked === 'kimi') {
                catalogs.setCommands('kimi', [{ name: 'status', description: 'Status' }], 0);
            }

            return Promise.resolve();
        });
        const bot = await botStore.create({ name: 'Ana', title: '', description: '' });

        botId = bot.id;
        await skillStore.save(botId, { name: 'report', description: 'Weekly report', text: 'Steps' });
        catalogs.setCommands('claude', [{ name: 'review', description: 'Review the diff' }, { name: 'report', description: 'Same name' }], 0);
        catalogs.setCommands('copilot', [{ name: 'plan', description: 'Plan' }], 0);
        service = new ChatService({
            botStore,
            messageStore: new MessageStore(opened.db),
            runner,
            dataDir,
            skillStore,
            providerModelCatalogs: catalogs,
            providerCommands: { load: loadCommands },
            providerTools: {
                available: ['claude', 'copilot'],
                connected: () => Promise.resolve(['claude', 'copilot']),
                providerFor: () => Promise.resolve(provider),
                setProvider: () => Promise.resolve(),
                offerProviders: () => Promise.resolve(),
            },
        });
    });

    afterEach(async () => {
        runner.endTurn();
        await vi.waitFor(() => {
            expect(service.isBusy(botId))
                .toBe(false);
        });
        service.dispose();
        opened.close();
        await rm(dataDir, { recursive: true, force: true });
    });

    async function waitForTurn(count: number): Promise<TurnRequest | undefined> {
        await vi.waitFor(() => {
            expect(runner.requests)
                .toHaveLength(count);
        });

        return runner.requests[count - 1];
    }

    it('lists the skills and the commands of the provider in use, never those of another one', async () => {
        const onClaude = await service.listSlashCommands(botId);

        provider = 'copilot';

        const onCopilot = await service.listSlashCommands(botId);

        expect(onClaude.map(entry => `${entry.kind} ${entry.name}`))
            .toEqual(['skill report', 'command review']);
        expect(onCopilot.map(entry => `${entry.kind} ${entry.name}`))
            .toEqual(['skill report', 'command plan']);
    });

    it('lists only the skills in a shared group', async () => {
        const listed = await service.listSlashCommands(botId, false);

        expect(listed.map(entry => entry.name))
            .toEqual(['report']);
        expect(loadCommands)
            .not.toHaveBeenCalled();
    });

    it('asks the CLI for its commands before the first turn, and waits longer for a sent one', async () => {
        provider = 'kimi';

        const listed = await service.listSlashCommands(botId);

        await service.sendMessage(botId, '/status');
        const request = await waitForTurn(1);

        expect(listed.map(entry => entry.name))
            .toEqual(['report', 'status']);
        expect(request?.isCommand)
            .toBe(true);
        expect(loadCommands.mock.calls)
            .toEqual([['kimi', 3000], ['kimi', 30_000]]);
    });

    it('sends an offered command to the CLI without the from line', async () => {
        await service.sendMessage(botId, '/review src');
        const request = await waitForTurn(1);

        expect(request?.prompt)
            .toBe('/review src');
        expect(request?.isCommand)
            .toBe(true);
    });

    it.each([
        ['a skill of the bot', '/report', undefined],
        ['a command of another provider', '/plan', undefined],
        ['a command CloudBot leaves out', '/model haiku', undefined],
        ['a text that only names a command', 'run /review', undefined],
        ['a command of a group member', '/review', 'Bia'],
    ])('keeps the from line on %s', async (_case, text, author) => {
        await service.sendMessage(botId, text, 'chat', undefined, undefined, undefined, author);
        const request = await waitForTurn(1);

        expect(request?.prompt)
            .toMatch(/^⟦from: /);
        expect(request?.prompt)
            .toContain(text);
        expect(request?.isCommand)
            .toBeUndefined();
    });

    it('keeps the from line on a command from a routine', async () => {
        await service.sendMessage(botId, '/review', 'routine');
        const request = await waitForTurn(1);

        expect(request?.isCommand)
            .toBeUndefined();
    });

    it('holds a command back during a turn, and runs it as a turn of its own after it', async () => {
        await service.sendMessage(botId, 'Hello');
        await waitForTurn(1);
        await service.sendMessage(botId, 'More');
        await service.sendMessage(botId, '/review src');

        expect(runner.delivered)
            .toHaveLength(1);
        expect(runner.delivered[0])
            .toContain('More');

        runner.endTurn();
        const second = await waitForTurn(2);

        expect(second?.prompt)
            .toBe('/review src');
    });
});
