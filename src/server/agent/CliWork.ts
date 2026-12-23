import type { CliMessage, CliSystemMessage } from './mapCliMessage.ts';

// The CLI names this when it reports what becomes of each message that carries a uuid.
const LIFECYCLE_CAPABILITY = 'msg_lifecycle_v1';
const DESCRIPTION_LENGTH = 80;

// What the CLI process of one turn is doing, read from its own messages: whether the agent writes a reply, which work runs in
// the background, which command of the main agent blocks it, and which messages the agent has not read yet.
class CliWork {
    // The CLI starts with the prompt of the turn, so a reply is under way from the start.
    isReplying = true;
    tasks: string[] = [];
    // True once anything ran in the background. The end of such work starts one more reply.
    hasUsedBackground = false;
    private reportsLifecycle = false;
    // The messages the agent has not read, by uuid, with what to call when it has.
    private readonly unread = new Map<string, (() => void) | undefined>();
    // The commands and subagents the main agent waits for, by task id, with the tool use that started each.
    private readonly blocking = new Map<string, string>();
    // The tool uses of the main agent that have no result yet.
    private readonly openToolUses = new Set<string>();

    get hasUnread(): boolean {
        return this.unread.size > 0;
    }

    get blockingToolUseIds(): string[] {
        return [...this.blocking.values()];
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

    read(message: CliMessage): void {
        switch (message.type) {
            case 'system':
                this.readSystem(message);

                return;
            case 'command_lifecycle':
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

            this.tasks = activeTasks.map(task => (task.description ?? 'Background work').slice(0, DESCRIPTION_LENGTH));
            this.hasUsedBackground ||= activeTasks.length > 0;
        }

        if (taskId === undefined) {
            return;
        }

        // The work of a subagent does not block the main agent.
        const isMainWork = message.owned_by_subagent !== true && message.parent_task_id === undefined;

        if (message.subtype === 'task_started' && message.is_backgrounded === false && isMainWork && message.tool_use_id !== undefined) {
            this.blocking.set(taskId, message.tool_use_id);
        }

        if (message.subtype === 'task_notification' || (message.subtype === 'task_updated' && message.patch?.is_backgrounded === true)) {
            this.blocking.delete(taskId);
        }
    }
}

export { CliWork };
