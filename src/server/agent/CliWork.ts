import type { RunningSubagent } from '../../shared/chatTypes.ts';
import { hasBackgroundWork } from './hasBackgroundWork.ts';
import type { CliBackgroundTask, CliMessage, CliSystemMessage } from './mapCliMessage.ts';

// The CLI names this when it reports what becomes of each message that carries a uuid.
const LIFECYCLE_CAPABILITY = 'msg_lifecycle_v1';
const DESCRIPTION_LENGTH = 80;
// The task type of a subagent. Any other task is a command, a workflow or a watcher.
const SUBAGENT_TASK_TYPE = 'local_agent';
// A task with one of these states still works. Every other state is an end, such as completed, failed or killed.
const LIVE_TASK_STATES = ['pending', 'running', 'paused'];

interface Subagent extends RunningSubagent {
    // The subagent that started this one.
    parentId: string | undefined;
}

function describeTask(description: string | undefined, fallback: string): string {
    return (description ?? fallback).slice(0, DESCRIPTION_LENGTH);
}

// What the CLI process of one turn is doing, read from its own messages: whether the agent writes a reply, which work runs in
// the background, which command of the main agent blocks it, and which messages the agent has not read yet.
class CliWork {
    // The CLI starts with the prompt of the turn, so a reply is under way from the start.
    isReplying = true;
    // The background work that is no subagent.
    tasks: string[] = [];
    // True once anything ran in the background. The end of such work starts one more reply.
    hasUsedBackground = false;
    private reportsLifecycle = false;
    // The uuid of the prompt of the turn, and true from when the CLI queues it until the CLI reads it.
    private readonly promptId: string | undefined;
    private isPromptQueued = false;
    // The messages the agent has not read, by uuid, with what to call when it has.
    private readonly unread = new Map<string, (() => void) | undefined>();
    // The commands and subagents the main agent waits for, by task id, with the tool use that started each.
    private readonly blocking = new Map<string, string>();
    // The tool uses of the main agent that have no result yet.
    private readonly openToolUses = new Set<string>();
    // The subagents that work now, by task id, in the order they started.
    private readonly runningSubagents = new Map<string, Subagent>();

    constructor(promptId?: string) {
        this.promptId = promptId;
    }

    get hasUnread(): boolean {
        return this.unread.size > 0;
    }

    get blockingToolUseIds(): string[] {
        return [...this.blocking.values()];
    }

    get subagents(): RunningSubagent[] {
        return [...this.runningSubagents.values()]
            .map(({ id, description, startedAt, isInBackground }) => ({ id, description, startedAt, isInBackground }));
    }

    get hasBackgroundWork(): boolean {
        return hasBackgroundWork(this);
    }

    get openToolUseIds(): string[] {
        return [...this.openToolUses];
    }

    // An older CLI does not say when it reads a message, so a message counts as read when it was written.
    addMessage(uuid: string, onRead: (() => void) | undefined): void {
        if (this.reportsLifecycle) {
            this.unread.set(uuid, onRead);

            return;
        }

        onRead?.();
    }

    // A session whose subagents were cut off, by a full stop or a restart, starts with an empty result about them. It comes before
    // the CLI reads the prompt, so it ends no reply. Checked with claude 2.1.356.
    isBeforePrompt(message: CliMessage): boolean {
        return this.isPromptQueued && message.type === 'result' && message.subtype === 'success' && !message.is_error;
    }

    read(message: CliMessage): void {
        if (this.isBeforePrompt(message)) {
            return;
        }

        switch (message.type) {
            case 'system':
                this.readSystem(message);

                return;
            case 'command_lifecycle':
                if (message.command_uuid === this.promptId) {
                    this.isPromptQueued = message.state === 'queued';
                }

                if (message.state === 'started') {
                    this.unread.get(message.command_uuid)?.();
                }

                // A cancelled message was never read, so nobody is told that it was.
                if (message.state !== 'queued') {
                    this.unread.delete(message.command_uuid);
                }

                return;
            case 'assistant':
                if ((message.parent_tool_use_id ?? null) === null) {
                    message.message.content.forEach((block) => {
                        if (block.type === 'tool_use') {
                            this.openToolUses.add(block.id);
                        }
                    });
                }

                return;
            case 'user':
                if (typeof message.message.content !== 'string') {
                    message.message.content.forEach((block) => {
                        if (block.type === 'tool_result') {
                            this.openToolUses.delete(block.tool_use_id);
                        }
                    });
                }

                return;
            case 'result':
                this.isReplying = false;
                this.openToolUses.clear();
                this.blocking.clear();
                this.dropSubagentsOfReply();

                return;
            default:
        }
    }

    private readSystem(message: CliSystemMessage): void {
        const taskId = message.task_id;

        if (message.subtype === 'init') {
            this.isReplying = true;
            this.reportsLifecycle = message.capabilities?.includes(LIFECYCLE_CAPABILITY) === true;
        }

        if (message.subtype === 'background_tasks_changed') {
            const activeTasks = (message.tasks ?? []).filter(task => task.ambient !== true);

            this.tasks = activeTasks.filter(task => task.task_type !== SUBAGENT_TASK_TYPE)
                .map(task => describeTask(task.description, 'Background work'));
            const subagentTasks = activeTasks.filter(task => task.task_type === SUBAGENT_TASK_TYPE);

            this.takeBackgroundSubagents(subagentTasks);
            this.hasUsedBackground ||= activeTasks.length > 0;
        }

        if (taskId === undefined) {
            return;
        }

        this.readSubagent(taskId, message);

        // The work of a subagent does not block the main agent.
        const isMainWork = message.owned_by_subagent !== true && message.parent_task_id === undefined;

        if (message.subtype === 'task_started' && message.is_backgrounded === false && isMainWork && message.tool_use_id !== undefined) {
            this.blocking.set(taskId, message.tool_use_id);
        }

        if (message.subtype === 'task_notification' || (message.subtype === 'task_updated' && message.patch?.is_backgrounded === true)) {
            this.blocking.delete(taskId);
        }
    }

    // The start, the move to the background and the end of one subagent.
    private readSubagent(taskId: string, message: CliSystemMessage): void {
        const status = message.patch?.status;
        const subagent = this.runningSubagents.get(taskId);

        if (message.subtype === 'task_started' && message.task_type === SUBAGENT_TASK_TYPE) {
            this.runningSubagents.set(taskId, {
                id: taskId,
                description: describeTask(message.description, 'Subagent'),
                startedAt: subagent?.startedAt ?? Date.now(),
                isInBackground: message.is_backgrounded === true,
                parentId: message.parent_task_id,
            });
        }

        if (message.subtype === 'task_updated' && message.patch?.is_backgrounded === true && subagent !== undefined) {
            this.runningSubagents.set(taskId, { ...subagent, isInBackground: true });
        }

        if (message.subtype === 'task_notification' || (message.subtype === 'task_updated' && status !== undefined && !LIVE_TASK_STATES.includes(status))) {
            this.runningSubagents.delete(taskId);
        }
    }

    // The CLI lists every background subagent that works, so one that is not in the list any more has ended.
    private takeBackgroundSubagents(tasks: CliBackgroundTask[]): void {
        const activeIds = tasks.map(task => task.task_id);

        [...this.runningSubagents.values()]
            .filter(subagent => subagent.isInBackground && !activeIds.includes(subagent.id))
            .forEach((subagent) => {
                this.runningSubagents.delete(subagent.id);
            });
        tasks.forEach((task) => {
            const known = this.runningSubagents.get(task.task_id);

            this.runningSubagents.set(task.task_id, {
                id: task.task_id,
                description: known?.description ?? describeTask(task.description, 'Subagent'),
                startedAt: known?.startedAt ?? task.start_time ?? Date.now(),
                isInBackground: true,
                parentId: known?.parentId ?? task.parent_task_id,
            });
        });
    }

    // A subagent the reply waited for cannot outlive the reply. One that a background subagent waits for goes on.
    private dropSubagentsOfReply(): void {
        const outlivesReply = (subagent: Subagent | undefined): boolean => {
            if (subagent === undefined || subagent.isInBackground) {
                return subagent !== undefined;
            }

            const parent = subagent.parentId === undefined ? undefined : this.runningSubagents.get(subagent.parentId);

            return outlivesReply(parent);
        };

        [...this.runningSubagents.values()]
            .filter(subagent => !outlivesReply(subagent))
            .forEach((subagent) => {
                this.runningSubagents.delete(subagent.id);
            });
    }
}

export { CliWork };
