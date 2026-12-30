import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentEvent } from './AgentEvent.ts';
import type { TurnInbox, TurnMessage } from './AgentRunner.ts';
import { BACKGROUND_AFTER_MS, BACKGROUND_SETTLE_MS, ClaudeCliEngine } from './ClaudeCliEngine.ts';
import type { LoopbackToolServer } from './createLoopbackToolServer.ts';

class FakeChild extends EventEmitter {
    readonly stdin = new PassThrough();
    readonly stdout = new PassThrough();
    readonly stderr = new PassThrough();
}

interface InputLine {
    type: string;
    uuid?: string;
    request_id?: string;
    message?: { content: unknown };
    request?: Record<string, unknown>;
}

const RESULT = { type: 'result', subtype: 'success', is_error: false, result: 'Done.', total_cost_usd: 0, duration_ms: 1 };
const PAUSED_RESULT = { type: 'result', subtype: 'error_during_execution', is_error: true, errors: [], duration_ms: 1 };
const INIT = { type: 'system', subtype: 'init', session_id: 's-1', tools: [], mcp_servers: [], capabilities: ['msg_lifecycle_v1'] };
const BUILD_TASK = { task_id: 'task-1', description: 'Build the app' };

// The messages have the shape claude 2.1.356 writes, taken from runs against a fake model server.
describe('ClaudeCliEngine background work', () => {
    let folder: string;
    let child: FakeChild;
    let inbox: TurnInbox;
    let input: InputLine[];
    let events: AgentEvent[];
    let withdrawn: string[];
    let controller: AbortController;
    let turnEnd: Promise<void>;
    let engine: ClaudeCliEngine;

    function say(message: object): void {
        child.stdout.write(`${JSON.stringify(message)}\n`);
    }

    // The engine reads the lines one by one, so the test waits until the last one was read.
    async function sayAll(messages: object[]): Promise<void> {
        const seenCount = events.length;

        messages.forEach(say);
        await vi.waitFor(() => {
            expect(events.length)
                .toBeGreaterThanOrEqual(seenCount + messages.length);
        });
    }

    function controls(): (Record<string, unknown> | undefined)[] {
        return input.filter(line => line.type === 'control_request')
            .map(line => line.request);
    }

    function deliver(message: TurnMessage): boolean | Promise<boolean> | undefined {
        return inbox.deliver?.(message);
    }

    function startTurn(turnInbox: TurnInbox | undefined): void {
        turnEnd = (async () => {
            for await (const event of engine.runTurn({ botId: 'bot-1', workspaceDir: folder, prompt: 'go', abortSignal: controller.signal, ...(turnInbox === undefined ? {} : { inbox: turnInbox }) })) {
                events.push(event);
            }
        })();
    }

    function connectChild(): void {
        child = new FakeChild();
        child.stdin.on('data', (chunk: Buffer) => {
            const lines = chunk.toString('utf8')
                .split('\n')
                .filter(line => line !== '')
                .map(line => JSON.parse(line) as InputLine);

            input.push(...lines);
        });
        // The CLI exits once its input ends.
        child.stdin.on('end', () => {
            child.stdout.end();
            child.emit('exit', 0);
        });
    }

    beforeEach(async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        folder = mkdtempSync(join(tmpdir(), 'cloudbot-background-test-'));
        inbox = {};
        input = [];
        events = [];
        withdrawn = [];
        controller = new AbortController();
        connectChild();
        const loopback: LoopbackToolServer = {
            grantTurn: () => ({
                folder,
                mcpConfigPath: '',
                settingsPath: '',
                mcpUrl: 'http://127.0.0.1:1/mcp',
                token: 'fake-token',
                agyReviewUrl: 'http://127.0.0.1:1/agy-review',
                agyReviewToken: 'fake-review-token',
                agyReviewEnvironment: {},
                noteToolUse: () => undefined,
                forgetRefusals: () => undefined,
                writeFile: name => join(folder, name),
                allowCall: () => undefined,
                release: () => undefined,
                withdrawCall: (toolUseId) => {
                    withdrawn.push(toolUseId);
                },
            }),
            close: () => Promise.resolve(),
        };

        engine = new ClaudeCliEngine({
            loopback,
            spawnFunction: () => child as unknown as ChildProcess,
            environment: {},
            signalProcess: () => undefined,
            endLeftovers: () => undefined,
        });

        startTurn(inbox);
        await sayAll([INIT]);
    });

    afterEach(async () => {
        controller.abort();
        child.stdin.end();
        await turnEnd;
        vi.useRealTimers();
        rmSync(folder, { recursive: true, force: true });
    });

    it('keeps the input open after a result while work goes on, takes a message, and ends after the last reply', async () => {
        await sayAll([{ type: 'system', subtype: 'background_tasks_changed', tasks: [BUILD_TASK] }, RESULT]);

        expect(child.stdin.writableEnded)
            .toBe(false);
        expect(events.filter(event => event.type === 'background_work'))
            .toMatchObject([
                { type: 'background_work', tasks: ['Build the app'], taskItems: [{ id: 'task-1', description: 'Build the app' }], subagents: [], isReplying: true },
                { type: 'background_work', tasks: ['Build the app'], taskItems: [{ id: 'task-1', description: 'Build the app' }], subagents: [], isReplying: false },
            ]);

        const onRead = vi.fn();

        expect(deliver({ text: 'How is it going?', onRead }))
            .toBe(true);
        await vi.waitFor(() => {
            expect(input.at(-1)?.message?.content)
                .toBe('How is it going?');
        });
        expect(onRead)
            .not.toHaveBeenCalled();

        await sayAll([{ type: 'command_lifecycle', command_uuid: input.at(-1)?.uuid, state: 'started' }, INIT, RESULT]);

        expect(onRead)
            .toHaveBeenCalledTimes(1);

        // The work ends, and the CLI may start one more reply about it, so the input closes only a moment later.
        await sayAll([{ type: 'system', subtype: 'background_tasks_changed', tasks: [] }]);
        expect(child.stdin.writableEnded)
            .toBe(false);
        await sayAll([INIT]);
        await vi.advanceTimersByTimeAsync(BACKGROUND_SETTLE_MS * 2);
        expect(child.stdin.writableEnded)
            .toBe(false);
        await sayAll([RESULT]);
        await vi.advanceTimersByTimeAsync(BACKGROUND_SETTLE_MS);
        await turnEnd;
        expect(child.stdin.writableEnded)
            .toBe(true);
    });

    // A closed input makes the CLI stop its subagents 10 minutes after the last reply. Checked with claude 2.1.356.
    it('keeps the input open for background work in a turn that takes no message', async () => {
        child.stdin.end();
        await turnEnd;
        connectChild();
        startTurn(undefined);
        await sayAll([INIT, { type: 'system', subtype: 'background_tasks_changed', tasks: [BUILD_TASK] }, RESULT]);
        await vi.advanceTimersByTimeAsync(60 * 60 * 1000);

        expect(child.stdin.writableEnded)
            .toBe(false);
        // The chat hears of the work, so its stall watch waits for it.
        expect(events.at(-1))
            .toMatchObject({ type: 'background_work', tasks: ['Build the app'], taskItems: [{ id: 'task-1', description: 'Build the app' }], subagents: [], isReplying: false });

        await sayAll([{ type: 'system', subtype: 'background_tasks_changed', tasks: [] }, INIT, RESULT]);
        await vi.advanceTimersByTimeAsync(BACKGROUND_SETTLE_MS);
        await turnEnd;

        expect(child.stdin.writableEnded)
            .toBe(true);
    });

    it('ends a turn without background work at its result', async () => {
        child.stdin.end();
        await turnEnd;
        connectChild();
        startTurn(undefined);
        await sayAll([INIT, RESULT]);
        await turnEnd;

        expect(child.stdin.writableEnded)
            .toBe(true);
    });

    // The order of claude 2.1.356 in a session whose subagents a full stop or a restart cut off.
    it('takes the result about cut off subagents, before the prompt is read, for no end of the turn', async () => {
        const promptId = input[0]?.uuid;
        const task = { task_id: 'agent-1', task_type: 'local_agent', description: 'Read the logs', start_time: 5 };

        await sayAll([{ type: 'command_lifecycle', command_uuid: promptId, state: 'queued' }, INIT, { ...RESULT, result: '' }]);
        expect(promptId)
            .toBeDefined();
        expect(child.stdin.writableEnded)
            .toBe(false);
        expect(events.some(event => event.type === 'turn_finished'))
            .toBe(false);

        await sayAll([{ type: 'command_lifecycle', command_uuid: promptId, state: 'started' }, INIT, { type: 'system', subtype: 'background_tasks_changed', tasks: [task] }, RESULT]);
        expect(child.stdin.writableEnded)
            .toBe(false);
        expect(events.at(-1))
            .toMatchObject({ type: 'background_work', isReplying: false });
        expect(deliver({ text: 'Are you there?' }))
            .toBe(true);
    });

    it('sends the images of a message with it', async () => {
        void deliver({ text: 'Look', images: [{ mediaType: 'image/png', data: 'AAAA' }] });

        await vi.waitFor(() => {
            expect(input.at(-1)?.message?.content)
                .toEqual([{ type: 'text', text: 'Look' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }]);
        });
    });

    it('refuses a command during a reply and takes it after the reply', async () => {
        expect(deliver({ text: '/review', startsReply: true }))
            .toBe(false);
        await sayAll([{ type: 'system', subtype: 'background_tasks_changed', tasks: [BUILD_TASK] }, RESULT]);
        expect(deliver({ text: '/review', startsReply: true }))
            .toBe(true);
    });

    it('moves a command that blocks the agent to the background after a while, and at once when a message waits', async () => {
        const started = { type: 'system', subtype: 'task_started', task_id: 'task-1', tool_use_id: 'toolu_1', is_backgrounded: false };

        await sayAll([started]);
        // waitFor moves the fake clock a little, so the check before the limit keeps a margin.
        await vi.advanceTimersByTimeAsync(BACKGROUND_AFTER_MS / 2);
        expect(controls())
            .toEqual([]);
        await vi.advanceTimersByTimeAsync(BACKGROUND_AFTER_MS / 2);
        await vi.waitFor(() => {
            expect(controls())
                .toEqual([{ subtype: 'background_tasks', tool_use_id: 'toolu_1' }]);
        });

        await sayAll([{ ...started, task_id: 'task-2', tool_use_id: 'toolu_2' }]);
        void deliver({ text: 'Are you there?' });
        await vi.waitFor(() => {
            expect(controls())
                .toEqual([{ subtype: 'background_tasks', tool_use_id: 'toolu_1' }, { subtype: 'background_tasks', tool_use_id: 'toolu_2' }]);
        });
    });

    it('leaves the commands of a subagent alone', async () => {
        await sayAll([{ type: 'system', subtype: 'task_started', task_id: 'task-1', tool_use_id: 'toolu_1', is_backgrounded: false, owned_by_subagent: true }]);
        await vi.advanceTimersByTimeAsync(BACKGROUND_AFTER_MS);

        expect(controls())
            .toEqual([]);
    });

    it('pauses the reply, spares the background work and shows no error for it', async () => {
        expect(inbox.pauseReply?.())
            .toBe(false);

        await sayAll([
            { type: 'system', subtype: 'background_tasks_changed', tasks: [BUILD_TASK] },
            { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} }] } },
        ]);

        expect(inbox.pauseReply?.())
            .toBe(true);
        await vi.waitFor(() => {
            expect(controls())
                .toEqual([{ subtype: 'interrupt', spare_background_tasks: true }]);
        });
        // The card of the call that the paused reply made closes.
        expect(withdrawn)
            .toEqual(['toolu_1']);

        await sayAll([PAUSED_RESULT]);

        expect(events.some(event => event.type === 'turn_error'))
            .toBe(false);
        expect(events.at(-1))
            .toMatchObject({ type: 'background_work', tasks: ['Build the app'], taskItems: [{ id: 'task-1', description: 'Build the app' }], subagents: [], isReplying: false });
        expect(child.stdin.writableEnded)
            .toBe(false);
        expect(inbox.pauseReply?.())
            .toBe(false);
    });

    it('keeps the input open while only a subagent works in the background', async () => {
        const task = { task_id: 'agent-1', task_type: 'local_agent', description: 'Read the logs', start_time: 5 };

        await sayAll([{ type: 'system', subtype: 'background_tasks_changed', tasks: [task] }, RESULT]);
        await vi.advanceTimersByTimeAsync(BACKGROUND_SETTLE_MS * 2);

        expect(child.stdin.writableEnded)
            .toBe(false);
        expect(events.at(-1))
            .toEqual({ type: 'background_work', tasks: [], subagents: [{ id: 'agent-1', description: 'Read the logs', startedAt: 5, isInBackground: true }], isReplying: false });

        await sayAll([{ type: 'system', subtype: 'background_tasks_changed', tasks: [] }]);
        await vi.advanceTimersByTimeAsync(BACKGROUND_SETTLE_MS);
        await turnEnd;
        expect(child.stdin.writableEnded)
            .toBe(true);
    });

    it('reports a subagent the reply waits for and says nothing of the end of that reply', async () => {
        const started = { type: 'system', subtype: 'task_started', task_id: 'agent-1', task_type: 'local_agent', tool_use_id: 'toolu_1', description: 'Read the logs', is_backgrounded: false };

        await sayAll([started, { type: 'system', subtype: 'task_notification', task_id: 'agent-1' }, RESULT]);
        await turnEnd;

        const reports = events.flatMap(event => (event.type === 'background_work' ? [[event.subagents?.map(subagent => subagent.description), event.isReplying]] : []));

        expect(reports)
            .toEqual([[['Read the logs'], true], [[], true]]);
    });

    it('ends the whole turn on a stop while only background work goes on', async () => {
        await sayAll([{ type: 'system', subtype: 'background_tasks_changed', tasks: [BUILD_TASK] }, RESULT]);
        controller.abort();
        await turnEnd;

        expect(controls())
            .toEqual([{ subtype: 'interrupt', cancel_queued: true }]);
        expect(child.stdin.writableEnded)
            .toBe(true);
    });

    it('attaches an MCP server on a live CLI process after control_response success and returns false on error', async () => {
        const task = { task_id: 'agent-1', task_type: 'local_agent', description: 'Read the logs', start_time: 5 };
        const memoryConfig = { type: 'http' as const, url: 'http://127.0.0.1:9226/mcp' };

        await sayAll([{ type: 'system', subtype: 'background_tasks_changed', tasks: [task] }, RESULT]);

        // First attempt returns a server error in control_response: must resolve false.
        const firstAttach = inbox.attachMcpServer?.('memory', memoryConfig);

        await vi.waitFor(() => {
            expect(controls())
                .toEqual([{ subtype: 'mcp_set_servers', servers: { memory: memoryConfig } }]);
        });
        const firstRequestId = input.findLast(line => line.type === 'control_request')?.request_id;

        await sayAll([{ type: 'control_response', response: { subtype: 'success', request_id: firstRequestId, response: { added: [], removed: [], errors: { memory: 'connection refused' } } } }]);
        await expect(firstAttach)
            .resolves.toBe(false);

        // Second attempt succeeds: must resolve true without stopping the CLI or background subagent.
        const secondAttach = inbox.attachMcpServer?.('memory', memoryConfig);

        await vi.waitFor(() => {
            expect(controls())
                .toHaveLength(2);
        });
        const secondRequestId = input.findLast(line => line.type === 'control_request')?.request_id;

        await sayAll([{ type: 'control_response', response: { subtype: 'success', request_id: secondRequestId, response: { added: ['memory'], removed: [], errors: {} } } }]);
        await expect(secondAttach)
            .resolves.toBe(true);
        expect(child.stdin.writableEnded)
            .toBe(false);

        await sayAll([{ type: 'system', subtype: 'background_tasks_changed', tasks: [] }]);
        await vi.advanceTimersByTimeAsync(BACKGROUND_SETTLE_MS);
        await turnEnd;
        expect(inbox.attachMcpServer)
            .toBeUndefined();
    });

    it('stops one running subagent or background task with stop_task without stopping the turn or others', async () => {
        const subagentTask = { task_id: 'agent-1', task_type: 'local_agent', description: 'Read the logs', start_time: 5 };

        await sayAll([{ type: 'system', subtype: 'background_tasks_changed', tasks: [subagentTask, BUILD_TASK] }, RESULT]);

        expect(inbox.stopTask?.('missing'))
            .toBe(false);
        expect(inbox.stopTask?.('agent-1'))
            .toBe(true);
        await vi.waitFor(() => {
            expect(controls())
                .toEqual([{ subtype: 'stop_task', task_id: 'agent-1' }]);
        });
        expect(child.stdin.writableEnded)
            .toBe(false);

        // Only agent-1 stops; BUILD_TASK keeps running.
        await sayAll([{ type: 'system', subtype: 'background_tasks_changed', tasks: [BUILD_TASK] }]);
        expect(events.at(-1))
            .toMatchObject({ type: 'background_work', tasks: ['Build the app'], subagents: [], isReplying: false });

        await sayAll([{ type: 'system', subtype: 'background_tasks_changed', tasks: [] }]);
        await vi.advanceTimersByTimeAsync(BACKGROUND_SETTLE_MS);
        await turnEnd;
    });

    it('switches model and effort on a live CLI process without stopping it or its background subagents', async () => {
        const task = { task_id: 'agent-1', task_type: 'local_agent', description: 'Read the logs', start_time: 5 };

        await sayAll([{ type: 'system', subtype: 'background_tasks_changed', tasks: [task] }, RESULT]);

        const modelChange = inbox.setModel?.('sonnet');

        await vi.waitFor(() => {
            expect(controls())
                .toEqual([{ subtype: 'set_model', model: 'sonnet' }]);
        });
        const modelReqId = input.findLast(line => line.type === 'control_request')?.request_id;

        await sayAll([{ type: 'control_response', response: { subtype: 'success', request_id: modelReqId, response: { model: 'claude-sonnet-5-6' } } }]);
        await expect(modelChange)
            .resolves.toBe('claude-sonnet-5-6');

        const effortChange = inbox.setEffort?.('medium');

        await vi.waitFor(() => {
            expect(controls())
                .toHaveLength(2);
        });
        expect(controls()[1])
            .toEqual({ subtype: 'apply_flag_settings', settings: { effortLevel: 'medium' } });
        const effortReqId = input.findLast(line => line.type === 'control_request')?.request_id;

        await sayAll([{ type: 'control_response', response: { subtype: 'success', request_id: effortReqId } }]);
        await expect(effortChange)
            .resolves.toBe(true);

        // Clearing an explicit effort back to provider default cannot be done live by apply_flag_settings.
        await expect(inbox.setEffort?.(null))
            .resolves.toBe(false);
        expect(controls())
            .toHaveLength(2);

        // Resetting model to provider default sends model: "default" and handles an error response safely.
        const defaultReset = inbox.setModel?.(null);

        await vi.waitFor(() => {
            expect(controls())
                .toHaveLength(3);
        });
        expect(controls()[2])
            .toEqual({ subtype: 'set_model', model: 'default' });
        const defaultReqId = input.findLast(line => line.type === 'control_request')?.request_id;

        await sayAll([{ type: 'control_response', response: { subtype: 'error', request_id: defaultReqId, error: 'unsupported' } }]);
        await expect(defaultReset)
            .resolves.toBeUndefined();

        expect(child.stdin.writableEnded)
            .toBe(false);

        await sayAll([{ type: 'system', subtype: 'background_tasks_changed', tasks: [] }]);
        await vi.advanceTimersByTimeAsync(BACKGROUND_SETTLE_MS);
        await turnEnd;
        expect(inbox.setModel)
            .toBeUndefined();
        expect(inbox.setEffort)
            .toBeUndefined();
    });

    it('reports the real model for a SendMessage-resumed subagent via agent_id and allows stopping it', async () => {
        const resumedTask = { task_id: 'a7724fb4a794fd199', task_type: 'local_agent', subagent_type: 'general-purpose', description: 'Resumed task', start_time: 1234 };

        await sayAll([
            { type: 'system', subtype: 'background_tasks_changed', tasks: [resumedTask] },
            { type: 'system', subtype: 'task_started', task_id: 'a7724fb4a794fd199', tool_use_id: 'toolu_send_0', task_type: 'local_agent', subagent_type: 'general-purpose', description: 'Resumed task', is_backgrounded: true },
            { type: 'assistant', parent_tool_use_id: 'toolu_old_pre_restart', agent_id: 'a7724fb4a794fd199', message: { model: 'claude-opus-5-6', content: [], usage: { input_tokens: 270_000, cache_read_input_tokens: 4_000 } } },
            RESULT,
        ]);

        expect(events.at(-1))
            .toEqual({
                type: 'background_work',
                tasks: [],
                subagents: [{ id: 'a7724fb4a794fd199', description: 'Resumed task', startedAt: 1234, isInBackground: true, model: 'claude-opus-5-6', contextTokens: 274_000 }],
                isReplying: false,
            });
        expect(inbox.stopTask?.('a7724fb4a794fd199'))
            .toBe(true);
        await vi.waitFor(() => {
            expect(controls())
                .toEqual([{ subtype: 'stop_task', task_id: 'a7724fb4a794fd199' }]);
        });

        await sayAll([{ type: 'system', subtype: 'background_tasks_changed', tasks: [] }]);
        await vi.advanceTimersByTimeAsync(BACKGROUND_SETTLE_MS);
        await turnEnd;
    });

    it('clears stale context tokens on compact_boundary and marks main assistant replies without init as replying', async () => {
        await sayAll([
            { type: 'system', subtype: 'background_tasks_changed', tasks: [BUILD_TASK] },
            { type: 'assistant', parent_tool_use_id: null, message: { model: 'claude-sonnet-5-6', content: [{ type: 'text', text: 'Working.' }], usage: { input_tokens: 200_000, cache_read_input_tokens: 76_000 } } },
            RESULT,
        ]);

        expect(events.findLast(event => event.type === 'turn_finished'))
            .toMatchObject({ type: 'turn_finished', contextTokens: 276_000 });

        // A subagent stream_event must not flip isReplying back to true while the main agent is idle.
        await sayAll([
            { type: 'stream_event', parent_tool_use_id: 'toolu_sub_1', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'subagent chunk' } } },
        ]);
        expect(events.findLast(event => event.type === 'background_work'))
            .toMatchObject({ type: 'background_work', isReplying: false });

        // A main-agent reply started by a CLI-internal cron or task notification without a new init flips isReplying back to true.
        await sayAll([
            { type: 'assistant', parent_tool_use_id: null, message: { model: 'claude-sonnet-5-6', content: [{ type: 'text', text: 'Check.' }] } },
        ]);
        expect(events.at(-1))
            .toMatchObject({ type: 'background_work', isReplying: true });

        await sayAll([RESULT]);
        expect(events.at(-1))
            .toMatchObject({ type: 'background_work', isReplying: false });

        // After /compact emits compact_boundary, the next result does not carry the stale pre-compaction context size.
        await sayAll([
            { type: 'system', subtype: 'compact_boundary' },
            RESULT,
        ]);
        const postCompactFinished = events.findLast(event => event.type === 'turn_finished');

        expect(postCompactFinished)
            .toMatchObject({ type: 'turn_finished' });
        expect(postCompactFinished)
            .not.toHaveProperty('contextTokens');

        await sayAll([{ type: 'system', subtype: 'background_tasks_changed', tasks: [] }]);
        await vi.advanceTimersByTimeAsync(BACKGROUND_SETTLE_MS);
        await turnEnd;
    });
});
