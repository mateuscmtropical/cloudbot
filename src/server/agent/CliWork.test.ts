import { beforeEach, describe, expect, it } from 'vitest';

import { CliWork } from './CliWork.ts';
import type { CliBackgroundTask, CliSystemMessage } from './mapCliMessage.ts';

const START_TIME = 1_798_050_786_014;

function started(taskId: string, description: string, isInBackground: boolean, parentId?: string): CliSystemMessage {
    return {
        type: 'system',
        subtype: 'task_started',
        task_id: taskId,
        tool_use_id: `toolu_${taskId}`,
        description,
        task_type: 'local_agent',
        is_backgrounded: isInBackground,
        ...(parentId === undefined ? {} : { parent_task_id: parentId }),
    };
}

function agentTask(taskId: string, description: string): CliBackgroundTask {
    return { task_id: taskId, task_type: 'local_agent', description, start_time: START_TIME };
}

// The messages have the shape and the order of claude 2.1.356, taken from runs against a fake model server.
describe('CliWork subagents', () => {
    let work: CliWork;

    function names(): string[] {
        return work.subagents.map(subagent => subagent.description);
    }

    function listBackground(...tasks: CliBackgroundTask[]): void {
        work.read({ type: 'system', subtype: 'background_tasks_changed', tasks });
    }

    beforeEach(() => {
        work = new CliWork();
    });

    it('counts a background subagent once, apart from the other background work, until it ends', () => {
        listBackground(agentTask('a1', 'Find the files'), { task_id: 'b1', task_type: 'local_bash', description: 'Build the app' });
        work.read(started('a1', 'Find the files', true));

        expect(work.subagents)
            .toEqual([{ id: 'a1', description: 'Find the files', startedAt: START_TIME, isInBackground: true }]);
        expect(work.tasks)
            .toEqual(['Build the app']);

        work.read({ type: 'system', subtype: 'task_updated', task_id: 'a1', patch: { status: 'completed' } });
        expect(names())
            .toEqual([]);
        expect(work.hasBackgroundWork)
            .toBe(true);
        listBackground();
        expect(work.hasBackgroundWork)
            .toBe(false);
    });

    it('counts a subagent the reply waits for, also after it moved to the background', () => {
        work.read(started('a1', 'Read the logs', false));
        expect(names())
            .toEqual(['Read the logs']);
        expect(work.hasBackgroundWork)
            .toBe(false);

        listBackground(agentTask('a1', 'Read the logs'));
        work.read({ type: 'system', subtype: 'task_updated', task_id: 'a1', patch: { is_backgrounded: true } });
        work.read({ type: 'result', subtype: 'success', is_error: false, result: '', total_cost_usd: 0, duration_ms: 1 });
        expect(names())
            .toEqual(['Read the logs']);
        expect(work.hasBackgroundWork)
            .toBe(true);
    });

    it('drops the subagent that a pause killed and keeps the ones in the background with their own subagents', () => {
        listBackground(agentTask('a1', 'Outer work'));
        work.read(started('a1', 'Outer work', true));
        work.read(started('a2', 'Nested helper', false, 'a1'));
        work.read(started('a3', 'Read the logs', false));
        work.read({ type: 'system', subtype: 'task_updated', task_id: 'a3', patch: { status: 'killed' } });
        work.read({ type: 'system', subtype: 'task_notification', task_id: 'a3' });
        work.read({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: [], total_cost_usd: 0, duration_ms: 1 });

        expect(names())
            .toEqual(['Outer work', 'Nested helper']);
    });

    it('drops a subagent the reply waited for when the reply ends without a word about it', () => {
        work.read(started('a1', 'Read the logs', false));
        work.read(started('a2', 'Nested helper', false, 'a1'));
        work.read({ type: 'result', subtype: 'success', is_error: false, result: '', total_cost_usd: 0, duration_ms: 1 });

        expect(names())
            .toEqual([]);
    });

    it('drops a background subagent the CLI no longer lists', () => {
        listBackground(agentTask('a1', 'One'), agentTask('a2', 'Two'));
        listBackground(agentTask('a2', 'Two'));

        expect(names())
            .toEqual(['Two']);
    });

    it('does not count the commands of a subagent', () => {
        work.read({ type: 'system', subtype: 'task_started', task_id: 'b1', tool_use_id: 'toolu_b1', task_type: 'local_bash', description: 'Wait a bit', is_backgrounded: false, owned_by_subagent: true });

        expect(names())
            .toEqual([]);
    });

    it('tracks real model, effort, context tokens and structured background tasks without guessing unknown values', () => {
        work.read({
            type: 'assistant',
            parent_tool_use_id: null,
            message: {
                content: [{ type: 'tool_use', id: 'toolu_a1', name: 'Agent', input: { description: 'Check logs', effort: 'high' } }],
            },
        });
        listBackground(agentTask('a1', 'Check logs'), { task_id: 'b1', task_type: 'local_bash', description: 'Build the app', start_time: START_TIME + 100 });
        work.read(started('a1', 'Check logs', true));
        work.read({
            type: 'assistant',
            parent_tool_use_id: 'toolu_a1',
            message: {
                model: 'claude-sonnet-5-6',
                content: [],
                usage: { input_tokens: 4200, cache_read_input_tokens: 800 },
            },
        });

        expect(work.subagents)
            .toEqual([{
                id: 'a1',
                description: 'Check logs',
                startedAt: START_TIME,
                isInBackground: true,
                model: 'claude-sonnet-5-6',
                effort: 'high',
                contextTokens: 5000,
            }]);
        expect(work.taskItems)
            .toEqual([{ id: 'b1', description: 'Build the app', startedAt: START_TIME + 100 }]);
        expect(work.hasTask('a1'))
            .toBe(true);
        expect(work.hasTask('b1'))
            .toBe(true);
        expect(work.hasTask('missing'))
            .toBe(false);
    });

    it('inherits main model and effort for default Agent launches and forks, without guessing effort on explicit model overrides', () => {
        const tracked = new CliWork(undefined, {
            custom_sonnet: { description: 'Helper', prompt: 'Help', model: 'claude-sonnet-5-6', effort: 'low' },
        }, { initialModel: 'claude-opus-5-6', initialEffort: 'high' });

        tracked.read({
            type: 'assistant',
            parent_tool_use_id: null,
            message: {
                model: 'claude-opus-5-6',
                content: [
                    { type: 'tool_use', id: 'toolu_inherit', name: 'Agent', input: { description: 'Inherit task', prompt: 'work' } },
                    { type: 'tool_use', id: 'toolu_override', name: 'Agent', input: { description: 'Sonnet override', prompt: 'work', model: 'sonnet' } },
                    { type: 'tool_use', id: 'toolu_fork', name: 'Agent', input: { description: 'Fork task', prompt: 'work', subagent_type: 'fork', model: 'haiku', effort: 'low' } },
                    { type: 'tool_use', id: 'toolu_custom', name: 'Agent', input: { description: 'Custom helper', prompt: 'work', subagent_type: 'custom_sonnet' } },
                ],
            },
        });

        tracked.read({ type: 'system', subtype: 'task_started', task_id: 'a_inherit', tool_use_id: 'toolu_inherit', task_type: 'local_agent', subagent_type: 'general-purpose', description: 'Inherit task', is_backgrounded: true });
        tracked.read({ type: 'system', subtype: 'task_started', task_id: 'a_override', tool_use_id: 'toolu_override', task_type: 'local_agent', subagent_type: 'general-purpose', description: 'Sonnet override', is_backgrounded: true });
        tracked.read({ type: 'system', subtype: 'task_started', task_id: 'a_fork', tool_use_id: 'toolu_fork', task_type: 'local_agent', subagent_type: 'fork', description: 'Fork task', is_backgrounded: true });
        tracked.read({ type: 'system', subtype: 'task_started', task_id: 'a_custom', tool_use_id: 'toolu_custom', task_type: 'local_agent', subagent_type: 'custom_sonnet', description: 'Custom helper', is_backgrounded: true });

        // CLI resolves the alias immediately in tool_use_result.resolvedModel before the first API reply.
        tracked.read({
            type: 'user',
            message: { content: [] },
            tool_use_result: { isAsync: true, agentId: 'a_override', resolvedModel: 'claude-sonnet-5-6' },
        });

        expect(tracked.subagents)
            .toEqual([
                expect.objectContaining({ id: 'a_inherit', model: 'claude-opus-5-6', effort: 'high' }),
                expect.objectContaining({ id: 'a_override', model: 'claude-sonnet-5-6' }),
                expect.objectContaining({ id: 'a_fork', model: 'claude-opus-5-6', effort: 'high' }),
                expect.objectContaining({ id: 'a_custom', model: 'claude-sonnet-5-6', effort: 'low' }),
            ]);
        // Explicit model override with no explicit effort must not assume main's high effort.
        expect(tracked.subagents.find(subagent => subagent.id === 'a_override')?.effort)
            .toBeUndefined();
    });

    it('matches SendMessage-resumed subagents by agent_id even when parent_tool_use_id is from before a restart', () => {
        const tracked = new CliWork(undefined, {
            custom_sonnet: { description: 'Helper', prompt: 'Help', model: 'claude-sonnet-5-6', effort: 'low' },
        }, {
            initialModel: 'claude-haiku-5-5',
            initialEffort: 'high',
            readSubagentMeta: taskId => (taskId === 'a_disk' ? { model: 'claude-sonnet-5-6', effort: 'high' } : undefined),
        });

        // Main calls SendMessage (not Agent) to resume three pre-restart subagents.
        tracked.read({
            type: 'system',
            subtype: 'background_tasks_changed',
            tasks: [
                { task_id: 'a_resumed', task_type: 'local_agent', subagent_type: 'general-purpose', description: 'Resumed general', start_time: START_TIME },
                { task_id: 'a_disk', task_type: 'local_agent', subagent_type: 'general-purpose', description: 'Resumed with meta', start_time: START_TIME + 10 },
                { task_id: 'a_fork', task_type: 'local_agent', subagent_type: 'fork', description: 'Resumed fork', start_time: START_TIME + 20 },
                { task_id: 'a_custom', task_type: 'local_agent', subagent_type: 'custom_sonnet', description: 'Resumed custom', start_time: START_TIME + 30 },
            ],
        });
        tracked.read({ type: 'system', subtype: 'task_started', task_id: 'a_resumed', tool_use_id: 'toolu_send_0', task_type: 'local_agent', subagent_type: 'general-purpose', description: 'Resumed general', is_backgrounded: true });
        tracked.read({ type: 'system', subtype: 'task_started', task_id: 'a_disk', tool_use_id: 'toolu_send_1', task_type: 'local_agent', subagent_type: 'general-purpose', description: 'Resumed with meta', is_backgrounded: true });
        tracked.read({ type: 'system', subtype: 'task_started', task_id: 'a_fork', tool_use_id: 'toolu_send_2', task_type: 'local_agent', subagent_type: 'fork', description: 'Resumed fork', is_backgrounded: true });
        tracked.read({ type: 'system', subtype: 'task_started', task_id: 'a_custom', tool_use_id: 'toolu_send_3', task_type: 'local_agent', subagent_type: 'custom_sonnet', description: 'Resumed custom', is_backgrounded: true });

        // task_progress arrives with token totals, and assistant arrives with OLD pre-restart parent_tool_use_id + agent_id.
        tracked.read({ type: 'system', subtype: 'task_progress', task_id: 'a_resumed', usage: { total_tokens: 274_000 } });
        tracked.read({
            type: 'assistant',
            parent_tool_use_id: 'toolu_old_pre_restart',
            agent_id: 'a_resumed',
            message: {
                model: 'claude-opus-5-6',
                content: [],
                usage: { input_tokens: 270_000, cache_read_input_tokens: 4_000 },
            },
        });
        // Synthetic error frame must not overwrite real model.
        tracked.read({
            type: 'assistant',
            parent_tool_use_id: 'toolu_old_pre_restart',
            agent_id: 'a_resumed',
            message: { model: '<synthetic>', content: [] },
        });

        expect(tracked.subagents)
            .toEqual([
                { id: 'a_resumed', description: 'Resumed general', startedAt: START_TIME, isInBackground: true, model: 'claude-opus-5-6', contextTokens: 274_000 },
                { id: 'a_disk', description: 'Resumed with meta', startedAt: START_TIME + 10, isInBackground: true, model: 'claude-sonnet-5-6', effort: 'high' },
                { id: 'a_fork', description: 'Resumed fork', startedAt: START_TIME + 20, isInBackground: true, model: 'claude-haiku-5-5', effort: 'high' },
                { id: 'a_custom', description: 'Resumed custom', startedAt: START_TIME + 30, isInBackground: true, model: 'claude-sonnet-5-6', effort: 'low' },
            ]);
        expect(tracked.hasTask('a_resumed'))
            .toBe(true);
    });

    it('remembers model and effort when a subagent finishes and is resumed later in the same process', () => {
        const tracked = new CliWork(undefined, undefined, { initialModel: 'claude-opus-5-6', initialEffort: 'medium' });

        tracked.read({
            type: 'assistant',
            parent_tool_use_id: null,
            message: { content: [{ type: 'tool_use', id: 'toolu_first', name: 'Agent', input: { description: 'First run', prompt: 'work', model: 'sonnet', effort: 'high' } }] },
        });
        tracked.read({ type: 'system', subtype: 'task_started', task_id: 'a_same', tool_use_id: 'toolu_first', task_type: 'local_agent', description: 'First run', is_backgrounded: true });
        tracked.read({ type: 'assistant', parent_tool_use_id: 'toolu_first', agent_id: 'a_same', message: { model: 'claude-sonnet-5-6', content: [] } });
        tracked.read({ type: 'system', subtype: 'task_notification', task_id: 'a_same' });

        // Later resumed via SendMessage in the same process.
        tracked.read({ type: 'system', subtype: 'task_started', task_id: 'a_same', tool_use_id: 'toolu_send', task_type: 'local_agent', description: 'First run', is_backgrounded: true });
        expect(tracked.subagents)
            .toEqual([expect.objectContaining({ id: 'a_same', model: 'claude-sonnet-5-6', effort: 'high' })]);
    });

    it('treats inherit and default as sentinels and ignores late synchronous tool_use_result on later fork resume', () => {
        const tracked = new CliWork(undefined, {
            inherit_helper: { description: 'Inherit', prompt: 'Help', model: 'inherit' },
        }, { initialModel: 'claude-opus-5-6', initialEffort: 'high' });

        // Agent call with model: 'inherit' inherits main model and effort instead of showing literal 'inherit'.
        tracked.read({
            type: 'assistant',
            parent_tool_use_id: null,
            message: {
                content: [
                    { type: 'tool_use', id: 'toolu_inh', name: 'Agent', input: { description: 'Inherit sentinel', prompt: 'work', model: 'inherit' } },
                    { type: 'tool_use', id: 'toolu_sync_fork', name: 'Agent', input: { description: 'Sync fork', prompt: 'work', subagent_type: 'fork' } },
                ],
            },
        });
        tracked.read({ type: 'system', subtype: 'task_started', task_id: 'a_inh', tool_use_id: 'toolu_inh', task_type: 'local_agent', subagent_type: 'inherit_helper', description: 'Inherit sentinel', is_backgrounded: true });
        tracked.read({ type: 'system', subtype: 'task_started', task_id: 'a_sync_fork', tool_use_id: 'toolu_sync_fork', task_type: 'local_agent', subagent_type: 'fork', description: 'Sync fork', is_backgrounded: false });

        expect(tracked.subagents)
            .toEqual([
                expect.objectContaining({ id: 'a_inh', model: 'claude-opus-5-6', effort: 'high' }),
                expect.objectContaining({ id: 'a_sync_fork', model: 'claude-opus-5-6', effort: 'high' }),
            ]);

        // Foreground fork finishes, then its synchronous tool_use_result arrives late.
        tracked.read({ type: 'system', subtype: 'task_notification', task_id: 'a_sync_fork' });
        tracked.read({
            type: 'user',
            message: { content: [] },
            tool_use_result: { agentId: 'a_sync_fork', resolvedModel: 'claude-opus-5-6' },
        });

        // Main resets to default (clears mainModel instead of storing literal 'default'), then switches to Sonnet.
        tracked.setMainModel('default');
        tracked.setMainModel('claude-sonnet-5-6');

        // Resuming the fork later must show the new main model (Sonnet), not the stale Opus resolvedModel.
        tracked.read({ type: 'system', subtype: 'task_started', task_id: 'a_sync_fork', tool_use_id: 'toolu_resume_fork', task_type: 'local_agent', subagent_type: 'fork', description: 'Sync fork', is_backgrounded: true });
        expect(tracked.subagents.find(subagent => subagent.id === 'a_sync_fork'))
            .toMatchObject({ id: 'a_sync_fork', model: 'claude-sonnet-5-6', effort: 'high' });
    });
});
