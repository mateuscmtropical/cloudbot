import { beforeEach, describe, expect, it } from 'vitest';

import { CliWork } from './CliWork.ts';
import type { CliBackgroundTask, CliSystemMessage } from './mapCliMessage.ts';

const START_TIME = 1_798_050_786_014;

function started(taskId: string, description: string, isInBackground: boolean, parentId?: string): CliSystemMessage {
    return {
        type: 'system', subtype: 'task_started', task_id: taskId, tool_use_id: `toolu_${taskId}`, description, task_type: 'local_agent', is_backgrounded: isInBackground,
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
});
