import { describe, expect, it, vi } from 'vitest';

import type { AgentEvent } from './AgentEvent.ts';
import type { AgentRunner, TurnRequest } from './AgentRunner.ts';
import { createHelperRunTool, runHelperTurn } from './createHelperRunTool.ts';

function runnerWith(events: AgentEvent[], seen: TurnRequest[] = []): AgentRunner {
    return {
        async* runTurn(request: TurnRequest): AsyncGenerator<AgentEvent> {
            seen.push(request);
            await Promise.resolve();
            yield* events;
        },
    };
}

const REQUEST: TurnRequest = { botId: 'bot-1', provider: 'gemini', workspaceDir: '/work', prompt: 'Read the page.', abortSignal: new AbortController().signal };

describe('runHelperTurn', () => {
    it('returns the report, shows activity and counts the cost', async () => {
        const seen: TurnRequest[] = [];
        const onActivity = vi.fn();
        const onCost = vi.fn();
        const runner = runnerWith([{ type: 'session', sessionId: 's1' }, { type: 'text', text: 'Found it.' }, { type: 'turn_finished', costUsd: 0.5 }], seen);

        const result = await runHelperTurn(runner, REQUEST, { onStart: vi.fn(), onActivity, onCost });

        expect(result)
            .toEqual({ content: [{ type: 'text', text: 'Found it.' }] });
        expect(seen[0]?.provider)
            .toBe('gemini');
        expect(onActivity)
            .toHaveBeenCalledTimes(3);
        expect(onCost)
            .toHaveBeenCalledWith(0.5);
    });

    it('reports the failure of the helper as a tool error', async () => {
        const runner = runnerWith([{ type: 'turn_error', message: 'Not connected.', isUsageLimit: false }]);

        const result = await runHelperTurn(runner, REQUEST, { onStart: vi.fn(), onActivity: vi.fn(), onCost: vi.fn() });

        expect(result)
            .toEqual({ content: [{ type: 'text', text: 'Not connected.' }], isError: true });
    });

    it('forwards session, runtime model, and context token updates to onProgress', async () => {
        const updates: unknown[] = [];
        const runner = runnerWith([
            { type: 'session', sessionId: 's1' },
            { type: 'runtime', model: 'claude-sonnet-5-6' },
            { type: 'text', text: 'Done.' },
            { type: 'turn_finished', contextTokens: 12_500 },
        ]);

        await runHelperTurn(runner, REQUEST, { onStart: vi.fn(), onActivity: vi.fn(), onCost: vi.fn() }, (update) => {
            updates.push(update);
        });

        expect(updates)
            .toEqual([{ model: 'claude-sonnet-5-6' }, { contextTokens: 12_500 }]);
    });
});

describe('createHelperRunTool', () => {
    it.each([
        ['ends', runnerWith([{ type: 'text', text: 'Found it.' }])],
        ['fails', {
            // eslint-disable-next-line require-yield
            async* runTurn(): AsyncGenerator<AgentEvent> {
                await Promise.resolve();
                throw new Error('The helper broke.');
            },
        }],
    ])('says when a helper starts and when it %s', async (_name, runner: AgentRunner) => {
        const onEnd = vi.fn();
        const onStart = vi.fn(() => onEnd);
        const helperTool = createHelperRunTool([{ kind: 'search', request: REQUEST }], runner, { onStart, onActivity: vi.fn(), onCost: vi.fn() });
        const run = Promise.resolve(helperTool.handler({ helper: 'search', task: 'Find the price.' }, undefined));

        expect(onStart)
            .toHaveBeenCalledTimes(1);
        expect(onStart.mock.calls[0]?.slice(0, 2))
            .toEqual(['search', 'Find the price.']);
        expect(onEnd)
            .not.toHaveBeenCalled();
        await run.catch(() => undefined);
        expect(onEnd)
            .toHaveBeenCalledTimes(1);
    });
});
