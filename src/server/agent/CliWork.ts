import type { RunningBackgroundTask, RunningSubagent } from '../../shared/chatTypes.ts';
import type { AgentDefinition } from './AgentRunner.ts';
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
    toolUseId: string | undefined;
    hasAssistantContext: boolean;
}

interface BackgroundTaskEntry extends RunningBackgroundTask {
    hasAssistantContext: boolean;
}

interface ToolLaunchMeta {
    model?: string | undefined;
    effort?: string | undefined;
}

interface PendingAssistantStats {
    model?: string | undefined;
    contextTokens?: number | undefined;
}

function describeTask(description: string | undefined, fallback: string): string {
    return (description ?? fallback).slice(0, DESCRIPTION_LENGTH);
}

function readOptionalString(value: unknown): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }

    const trimmed = value.trim();

    return trimmed === '' ? undefined : trimmed;
}

function readToolLaunchMeta(toolName: string, input: unknown): ToolLaunchMeta | undefined {
    if (toolName !== 'Agent' && toolName !== 'Task') {
        return undefined;
    }

    if (typeof input !== 'object' || input === null) {
        return undefined;
    }

    const record = input as Record<string, unknown>;
    const model = readOptionalString(record.model);
    const effort = readOptionalString(record.effort);

    if (model === undefined && effort === undefined) {
        return undefined;
    }

    return { model, effort };
}

function withOptionalDetails<T extends { model?: string | undefined; effort?: string | undefined; contextTokens?: number | undefined }>(
    base: Omit<T, 'model' | 'effort' | 'contextTokens'>,
    details: { model?: string | undefined; effort?: string | undefined; contextTokens?: number | undefined },
): T {
    return {
        ...base,
        ...(details.model === undefined ? {} : { model: details.model }),
        ...(details.effort === undefined ? {} : { effort: details.effort }),
        ...(details.contextTokens === undefined ? {} : { contextTokens: details.contextTokens }),
    } as T;
}

// What the CLI process of one turn is doing, read from its own messages: whether the agent writes a reply, which work runs in
// the background, which command of the main agent blocks it, and which messages the agent has not read yet.
class CliWork {
    // The CLI starts with the prompt of the turn, so a reply is under way from the start.
    isReplying = true;
    // True once anything ran in the background. The end of such work starts one more reply.
    hasUsedBackground = false;
    private reportsLifecycle = false;
    // The uuid of the prompt of the turn, and true from when the CLI queues it until the CLI reads it.
    private readonly promptId: string | undefined;
    private readonly helperAgents: Record<string, AgentDefinition>;
    private isPromptQueued = false;
    // The messages the agent has not read, by uuid, with what to call when it has.
    private readonly unread = new Map<string, (() => void) | undefined>();
    // The commands and subagents the main agent waits for, by task id, with the tool use that started each.
    private readonly blocking = new Map<string, string>();
    // The tool uses of the main agent that have no result yet.
    private readonly openToolUses = new Set<string>();
    // Explicit model or effort passed in Agent tool calls, keyed by tool_use_id.
    private readonly toolLaunchMeta = new Map<string, ToolLaunchMeta>();
    // Maps a spawning tool_use_id to its running subagent task_id.
    private readonly taskIdByToolUseId = new Map<string, string>();
    // Subagent assistant usage/model that arrived before task_started linked the tool_use_id.
    private readonly pendingAssistantStats = new Map<string, PendingAssistantStats>();
    // The subagents that work now, by task id, in the order they started.
    private readonly runningSubagents = new Map<string, Subagent>();
    // The background tasks besides subagents that work now, by task id, in the order they started.
    private readonly runningBackgroundTasks = new Map<string, BackgroundTaskEntry>();

    constructor(promptId?: string, helperAgents?: Record<string, AgentDefinition>) {
        this.promptId = promptId;
        this.helperAgents = helperAgents ?? {};
    }

    get hasUnread(): boolean {
        return this.unread.size > 0;
    }

    get blockingToolUseIds(): string[] {
        return [...this.blocking.values()];
    }

    // The background work descriptions that are not subagents.
    get tasks(): string[] {
        return [...this.runningBackgroundTasks.values()]
            .map(task => task.description);
    }

    get taskItems(): RunningBackgroundTask[] {
        return [...this.runningBackgroundTasks.values()]
            .map(task => withOptionalDetails<RunningBackgroundTask>(
                { id: task.id, description: task.description, startedAt: task.startedAt },
                task,
            ));
    }

    get subagents(): RunningSubagent[] {
        return [...this.runningSubagents.values()]
            .map(subagent => withOptionalDetails<RunningSubagent>(
                { id: subagent.id, description: subagent.description, startedAt: subagent.startedAt, isInBackground: subagent.isInBackground },
                subagent,
            ));
    }

    get hasBackgroundWork(): boolean {
        return hasBackgroundWork(this);
    }

    get openToolUseIds(): string[] {
        return [...this.openToolUses];
    }

    hasTask(taskId: string): boolean {
        return this.runningSubagents.has(taskId) || this.runningBackgroundTasks.has(taskId);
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
            case 'assistant': {
                const parentToolUseId = message.parent_tool_use_id ?? null;

                if (parentToolUseId === null) {
                    message.message.content.forEach((block) => {
                        if (block.type === 'tool_use') {
                            this.openToolUses.add(block.id);

                            const launchMeta = readToolLaunchMeta(block.name, block.input);

                            if (launchMeta !== undefined) {
                                this.toolLaunchMeta.set(block.id, launchMeta);
                            }
                        }
                    });
                } else {
                    this.readSubagentAssistant(parentToolUseId, message.message.model, message.message.usage);
                }

                return;
            }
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

    private readSubagentAssistant(
        parentToolUseId: string,
        rawModel: string | undefined,
        usage: { input_tokens?: number | undefined; cache_creation_input_tokens?: number | undefined; cache_read_input_tokens?: number | undefined } | undefined,
    ): void {
        const model = readOptionalString(rawModel);
        const contextTokens = usage === undefined
            ? undefined
            : (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);

        if (model === undefined && contextTokens === undefined) {
            return;
        }

        const taskId = this.taskIdByToolUseId.get(parentToolUseId);
        const subagent = taskId === undefined ? undefined : this.runningSubagents.get(taskId);

        if (taskId === undefined || subagent === undefined) {
            const existing = this.pendingAssistantStats.get(parentToolUseId);

            this.pendingAssistantStats.set(parentToolUseId, {
                model: model ?? existing?.model,
                contextTokens: contextTokens ?? existing?.contextTokens,
            });

            return;
        }

        this.runningSubagents.set(taskId, {
            ...subagent,
            ...(model === undefined ? {} : { model }),
            ...(contextTokens === undefined ? {} : { contextTokens, hasAssistantContext: true }),
        });
    }

    private readSystem(message: CliSystemMessage): void {
        const taskId = message.task_id;

        if (message.subtype === 'init') {
            this.isReplying = true;
            this.reportsLifecycle = message.capabilities?.includes(LIFECYCLE_CAPABILITY) === true;
        }

        if (message.subtype === 'background_tasks_changed') {
            const activeTasks = (message.tasks ?? []).filter(task => task.ambient !== true);
            const nonSubagentTasks = activeTasks.filter(task => task.task_type !== SUBAGENT_TASK_TYPE);
            const subagentTasks = activeTasks.filter(task => task.task_type === SUBAGENT_TASK_TYPE);

            this.takeBackgroundTasks(nonSubagentTasks);
            this.takeBackgroundSubagents(subagentTasks);
            this.hasUsedBackground ||= activeTasks.length > 0;
        }

        if (taskId === undefined) {
            return;
        }

        this.readSubagent(taskId, message);
        this.readBackgroundTask(taskId, message);
        this.readTaskProgress(taskId, message);

        // The work of a subagent does not block the main agent.
        const isMainWork = message.owned_by_subagent !== true && message.parent_task_id === undefined;

        if (message.subtype === 'task_started' && message.is_backgrounded === false && isMainWork && message.tool_use_id !== undefined) {
            this.blocking.set(taskId, message.tool_use_id);
        }

        if (message.subtype === 'task_notification' || (message.subtype === 'task_updated' && message.patch?.is_backgrounded === true)) {
            this.blocking.delete(taskId);
        }
    }

    // The start, the move to the background, metadata updates and the end of one subagent.
    private readSubagent(taskId: string, message: CliSystemMessage): void {
        const status = message.patch?.status;
        const subagent = this.runningSubagents.get(taskId);

        if (message.subtype === 'task_started' && message.task_type === SUBAGENT_TASK_TYPE) {
            const toolUseId = message.tool_use_id;
            const launchMeta = toolUseId === undefined ? undefined : this.toolLaunchMeta.get(toolUseId);
            const helperDef = message.subagent_type === undefined ? undefined : this.helperAgents[message.subagent_type];
            const pendingStats = toolUseId === undefined ? undefined : this.pendingAssistantStats.get(toolUseId);

            if (toolUseId !== undefined) {
                this.taskIdByToolUseId.set(toolUseId, taskId);
                this.pendingAssistantStats.delete(toolUseId);
            }

            const model = pendingStats?.model
                ?? subagent?.model
                ?? readOptionalString(message.model)
                ?? launchMeta?.model
                ?? readOptionalString(helperDef?.model);
            const effort = subagent?.effort
                ?? readOptionalString(message.effort)
                ?? launchMeta?.effort
                ?? readOptionalString(helperDef?.effort);
            const contextTokens = pendingStats?.contextTokens ?? subagent?.contextTokens;

            this.runningSubagents.set(taskId, {
                id: taskId,
                description: describeTask(message.description, 'Subagent'),
                startedAt: subagent?.startedAt ?? Date.now(),
                isInBackground: message.is_backgrounded === true,
                parentId: message.parent_task_id,
                toolUseId: toolUseId ?? subagent?.toolUseId,
                hasAssistantContext: pendingStats?.contextTokens !== undefined || subagent?.hasAssistantContext === true,
                ...(model === undefined ? {} : { model }),
                ...(effort === undefined ? {} : { effort }),
                ...(contextTokens === undefined ? {} : { contextTokens }),
            });
        }

        if (message.subtype === 'task_updated' && subagent !== undefined) {
            const nextModel = readOptionalString(message.patch?.model) ?? subagent.model;
            const nextEffort = readOptionalString(message.patch?.effort) ?? subagent.effort;
            const isInBackground = message.patch?.is_backgrounded === true ? true : subagent.isInBackground;

            this.runningSubagents.set(taskId, {
                ...subagent,
                isInBackground,
                ...(nextModel === undefined ? {} : { model: nextModel }),
                ...(nextEffort === undefined ? {} : { effort: nextEffort }),
            });
        }

        if (message.subtype === 'task_notification' || (message.subtype === 'task_updated' && status !== undefined && !LIVE_TASK_STATES.includes(status))) {
            this.removeSubagent(taskId);
        }
    }

    private readBackgroundTask(taskId: string, message: CliSystemMessage): void {
        const status = message.patch?.status;
        const existing = this.runningBackgroundTasks.get(taskId);

        if (message.subtype === 'task_started' && message.task_type !== SUBAGENT_TASK_TYPE && message.is_backgrounded === true) {
            const model = readOptionalString(message.model) ?? existing?.model;
            const effort = readOptionalString(message.effort) ?? existing?.effort;

            this.runningBackgroundTasks.set(taskId, {
                id: taskId,
                description: existing?.description ?? describeTask(message.description, 'Background work'),
                startedAt: existing?.startedAt ?? Date.now(),
                hasAssistantContext: existing?.hasAssistantContext === true,
                ...(model === undefined ? {} : { model }),
                ...(effort === undefined ? {} : { effort }),
                ...(existing?.contextTokens === undefined ? {} : { contextTokens: existing.contextTokens }),
            });
        }

        if (message.subtype === 'task_updated' && existing !== undefined) {
            const nextModel = readOptionalString(message.patch?.model) ?? existing.model;
            const nextEffort = readOptionalString(message.patch?.effort) ?? existing.effort;

            this.runningBackgroundTasks.set(taskId, {
                ...existing,
                ...(nextModel === undefined ? {} : { model: nextModel }),
                ...(nextEffort === undefined ? {} : { effort: nextEffort }),
            });
        }

        if (message.subtype === 'task_notification' || (message.subtype === 'task_updated' && status !== undefined && !LIVE_TASK_STATES.includes(status))) {
            this.runningBackgroundTasks.delete(taskId);
        }
    }

    private readTaskProgress(taskId: string, message: CliSystemMessage): void {
        if (message.subtype !== 'task_progress') {
            return;
        }

        const totalTokens = message.usage?.total_tokens;

        if (typeof totalTokens !== 'number' || !Number.isFinite(totalTokens) || totalTokens < 0) {
            return;
        }

        const subagent = this.runningSubagents.get(taskId);

        if (subagent !== undefined && !subagent.hasAssistantContext) {
            this.runningSubagents.set(taskId, { ...subagent, contextTokens: totalTokens });

            return;
        }

        const backgroundTask = this.runningBackgroundTasks.get(taskId);

        if (backgroundTask !== undefined && !backgroundTask.hasAssistantContext) {
            this.runningBackgroundTasks.set(taskId, { ...backgroundTask, contextTokens: totalTokens });
        }
    }

    private takeBackgroundTasks(tasks: CliBackgroundTask[]): void {
        const activeIds = tasks.map(task => task.task_id);

        [...this.runningBackgroundTasks.keys()]
            .filter(taskId => !activeIds.includes(taskId))
            .forEach((taskId) => {
                this.runningBackgroundTasks.delete(taskId);
            });
        tasks.forEach((task) => {
            const known = this.runningBackgroundTasks.get(task.task_id);

            this.runningBackgroundTasks.set(task.task_id, {
                id: task.task_id,
                description: known?.description ?? describeTask(task.description, 'Background work'),
                startedAt: known?.startedAt ?? task.start_time ?? Date.now(),
                hasAssistantContext: known?.hasAssistantContext === true,
                ...(known?.model === undefined ? {} : { model: known.model }),
                ...(known?.effort === undefined ? {} : { effort: known.effort }),
                ...(known?.contextTokens === undefined ? {} : { contextTokens: known.contextTokens }),
            });
        });
    }

    // The CLI lists every background subagent that works, so one that is not in the list any more has ended.
    private takeBackgroundSubagents(tasks: CliBackgroundTask[]): void {
        const activeIds = tasks.map(task => task.task_id);

        [...this.runningSubagents.values()]
            .filter(subagent => subagent.isInBackground && !activeIds.includes(subagent.id))
            .forEach((subagent) => {
                this.removeSubagent(subagent.id);
            });
        tasks.forEach((task) => {
            const known = this.runningSubagents.get(task.task_id);

            this.runningSubagents.set(task.task_id, {
                id: task.task_id,
                description: known?.description ?? describeTask(task.description, 'Subagent'),
                startedAt: known?.startedAt ?? task.start_time ?? Date.now(),
                isInBackground: true,
                parentId: known?.parentId ?? task.parent_task_id,
                toolUseId: known?.toolUseId,
                hasAssistantContext: known?.hasAssistantContext === true,
                ...(known?.model === undefined ? {} : { model: known.model }),
                ...(known?.effort === undefined ? {} : { effort: known.effort }),
                ...(known?.contextTokens === undefined ? {} : { contextTokens: known.contextTokens }),
            });
        });
    }

    private removeSubagent(taskId: string): void {
        const existing = this.runningSubagents.get(taskId);

        if (existing?.toolUseId !== undefined) {
            this.taskIdByToolUseId.delete(existing.toolUseId);
            this.toolLaunchMeta.delete(existing.toolUseId);
            this.pendingAssistantStats.delete(existing.toolUseId);
        }

        this.runningSubagents.delete(taskId);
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
                this.removeSubagent(subagent.id);
            });
    }
}

export { CliWork };
