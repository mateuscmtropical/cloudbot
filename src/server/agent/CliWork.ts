import type { RunningBackgroundTask, RunningSubagent } from '../../shared/chatTypes.ts';
import type { AgentDefinition } from './AgentRunner.ts';
import { hasBackgroundWork } from './hasBackgroundWork.ts';
import type { CliBackgroundTask, CliMessage, CliSystemMessage } from './mapCliMessage.ts';
import type { SubagentDiskMeta } from './readSubagentMeta.ts';

// The CLI names this when it reports what becomes of each message that carries a uuid.
const LIFECYCLE_CAPABILITY = 'msg_lifecycle_v1';
const DESCRIPTION_LENGTH = 80;
// The task type of a subagent. Any other task is a command, a workflow or a watcher.
const SUBAGENT_TASK_TYPE = 'local_agent';
const FORK_SUBAGENT_TYPE = 'fork';
// A task with one of these states still works. Every other state is an end, such as completed, failed or killed.
const LIVE_TASK_STATES = ['pending', 'running', 'paused'];

interface CliWorkOptions {
    initialModel?: string | undefined;
    initialEffort?: string | null | undefined;
    readSubagentMeta?: ((taskId: string) => SubagentDiskMeta | undefined) | undefined;
}

interface Subagent extends RunningSubagent {
    // The subagent that started this one.
    parentId: string | undefined;
    toolUseId: string | undefined;
    subagentType: string | undefined;
    hasAssistantModel: boolean;
    hasAssistantContext: boolean;
}

interface BackgroundTaskEntry extends RunningBackgroundTask {
    hasAssistantModel: boolean;
    hasAssistantContext: boolean;
}

interface ToolLaunchMeta {
    subagentType?: string | undefined;
    model?: string | undefined;
    effort?: string | undefined;
}

interface PendingAssistantStats {
    model?: string | undefined;
    contextTokens?: number | undefined;
}

interface ResolvedLaunchModel {
    agentId: string;
    model: string;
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

function readModelValue(value: unknown): string | undefined {
    const text = readOptionalString(value);

    if (text === undefined || text.startsWith('<')) {
        return undefined;
    }

    const lowered = text.toLowerCase();

    return lowered === 'inherit' || lowered === 'default' ? undefined : text;
}

function readToolLaunchMeta(toolName: string, input: unknown): ToolLaunchMeta | undefined {
    if (toolName !== 'Agent' && toolName !== 'Task') {
        return undefined;
    }

    if (typeof input !== 'object' || input === null) {
        return {};
    }

    const record = input as Record<string, unknown>;
    const subagentType = readOptionalString(record.subagent_type);
    const model = readModelValue(record.model);
    const effort = readOptionalString(record.effort);

    return { subagentType, model, effort };
}

function readToolUseResultModel(toolUseResult: unknown): ResolvedLaunchModel | undefined {
    if (typeof toolUseResult !== 'object' || toolUseResult === null) {
        return undefined;
    }

    const record = toolUseResult as Record<string, unknown>;
    const agentId = readOptionalString(record.agentId);
    const model = readModelValue(record.resolvedModel);

    if (agentId === undefined || model === undefined) {
        return undefined;
    }

    return { agentId, model };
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
    private readonly readSubagentMeta: ((taskId: string) => SubagentDiskMeta | undefined) | undefined;
    private mainModel: string | undefined;
    private mainEffort: string | undefined;
    private isPromptQueued = false;
    // The messages the agent has not read, by uuid, with what to call when it has.
    private readonly unread = new Map<string, (() => void) | undefined>();
    // The commands and subagents the main agent waits for, by task id, with the tool use that started each.
    private readonly blocking = new Map<string, string>();
    // The tool uses of the main agent that have no result yet.
    private readonly openToolUses = new Set<string>();
    // Agent/Task tool calls seen in this process, keyed by tool_use_id.
    private readonly toolLaunchMeta = new Map<string, ToolLaunchMeta>();
    // Maps a spawning tool_use_id to its running subagent task_id.
    private readonly taskIdByToolUseId = new Map<string, string>();
    // Subagent assistant usage/model that arrived before task_started linked the tool_use_id or agent_id.
    private readonly pendingAssistantStats = new Map<string, PendingAssistantStats>();
    private readonly pendingAssistantStatsByAgentId = new Map<string, PendingAssistantStats>();
    // Resolved launch models reported in tool_use_result before task_started arrived.
    private readonly pendingResolvedModels = new Map<string, string>();
    // Last known model/effort of subagents that already ran in this process, for in-process SendMessage resumes.
    private readonly rememberedSubagentMeta = new Map<string, SubagentDiskMeta>();
    // Subagents that already ended in this process, so late synchronous tool_use_result frames never leak pending models.
    private readonly endedSubagentIds = new Set<string>();
    // The subagents that work now, by task id, in the order they started.
    private readonly runningSubagents = new Map<string, Subagent>();
    // The background tasks besides subagents that work now, by task id, in the order they started.
    private readonly runningBackgroundTasks = new Map<string, BackgroundTaskEntry>();

    constructor(promptId?: string, helperAgents?: Record<string, AgentDefinition>, options?: CliWorkOptions) {
        this.promptId = promptId;
        this.helperAgents = helperAgents ?? {};
        this.mainModel = readModelValue(options?.initialModel);
        this.mainEffort = readOptionalString(options?.initialEffort);
        this.readSubagentMeta = options?.readSubagentMeta;
    }

    setMainModel(model: string | null | undefined): void {
        if (model === undefined) {
            return;
        }

        if (model === null || model.trim()
            .toLowerCase() === 'default') {
            this.mainModel = undefined;

            return;
        }

        const cleaned = readModelValue(model);

        if (cleaned !== undefined) {
            this.mainModel = cleaned;
        }
    }

    setMainEffort(effort: string | null | undefined): void {
        this.mainEffort = readOptionalString(effort);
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
            case 'stream_event': {
                const parentToolUseId = message.parent_tool_use_id ?? null;
                const agentId = readOptionalString(message.agent_id);

                if (parentToolUseId === null && agentId === undefined) {
                    this.isReplying = true;
                }

                return;
            }
            case 'assistant': {
                const parentToolUseId = message.parent_tool_use_id ?? null;
                const agentId = readOptionalString(message.agent_id);

                if (parentToolUseId === null && agentId === undefined) {
                    this.isReplying = true;

                    if (message.error === undefined) {
                        this.setMainModel(message.message.model);
                    }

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
                    this.readSubagentAssistant(parentToolUseId, agentId, message.message.model, message.message.usage);
                }

                return;
            }
            case 'user': {
                if (typeof message.message.content !== 'string') {
                    message.message.content.forEach((block) => {
                        if (block.type === 'tool_result') {
                            this.openToolUses.delete(block.tool_use_id);
                        }
                    });
                }

                const resolved = readToolUseResultModel(message.tool_use_result);

                if (resolved !== undefined) {
                    this.applyResolvedLaunchModel(resolved.agentId, resolved.model);
                }

                return;
            }
            case 'result':
                this.isReplying = false;
                this.openToolUses.clear();
                this.blocking.clear();
                this.dropSubagentsOfReply();

                return;
            default:
        }
    }

    private applyResolvedLaunchModel(agentId: string, model: string): void {
        const subagent = this.runningSubagents.get(agentId);

        if (subagent !== undefined) {
            if (!subagent.hasAssistantModel) {
                this.runningSubagents.set(agentId, { ...subagent, model });
            }

            return;
        }

        if (this.endedSubagentIds.has(agentId)) {
            return;
        }

        this.pendingResolvedModels.set(agentId, model);
    }

    private readSubagentAssistant(
        parentToolUseId: string | null,
        agentId: string | undefined,
        rawModel: string | undefined,
        usage: { input_tokens?: number | undefined; cache_creation_input_tokens?: number | undefined; cache_read_input_tokens?: number | undefined } | undefined,
    ): void {
        const model = readModelValue(rawModel);
        const contextTokens = usage === undefined
            ? undefined
            : (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);

        if (model === undefined && contextTokens === undefined) {
            return;
        }

        // Match by agent_id first: for subagents resumed with SendMessage across a restart, parent_tool_use_id still holds
        // the original pre-restart Agent tool_use_id, while agent_id always matches the running task_id.
        const directSubagent = agentId === undefined ? undefined : this.runningSubagents.get(agentId);

        if (agentId !== undefined && directSubagent !== undefined) {
            this.runningSubagents.set(agentId, {
                ...directSubagent,
                ...(model === undefined ? {} : { model, hasAssistantModel: true }),
                ...(contextTokens === undefined ? {} : { contextTokens, hasAssistantContext: true }),
            });

            return;
        }

        const directBackgroundTask = agentId === undefined ? undefined : this.runningBackgroundTasks.get(agentId);

        if (agentId !== undefined && directBackgroundTask !== undefined) {
            this.runningBackgroundTasks.set(agentId, {
                ...directBackgroundTask,
                ...(model === undefined ? {} : { model, hasAssistantModel: true }),
                ...(contextTokens === undefined ? {} : { contextTokens, hasAssistantContext: true }),
            });

            return;
        }

        const mappedTaskId = parentToolUseId === null ? undefined : this.taskIdByToolUseId.get(parentToolUseId);
        const mappedSubagent = mappedTaskId === undefined ? undefined : this.runningSubagents.get(mappedTaskId);

        if (mappedTaskId !== undefined && mappedSubagent !== undefined) {
            this.runningSubagents.set(mappedTaskId, {
                ...mappedSubagent,
                ...(model === undefined ? {} : { model, hasAssistantModel: true }),
                ...(contextTokens === undefined ? {} : { contextTokens, hasAssistantContext: true }),
            });

            return;
        }

        const mappedBackgroundTask = mappedTaskId === undefined ? undefined : this.runningBackgroundTasks.get(mappedTaskId);

        if (mappedTaskId !== undefined && mappedBackgroundTask !== undefined) {
            this.runningBackgroundTasks.set(mappedTaskId, {
                ...mappedBackgroundTask,
                ...(model === undefined ? {} : { model, hasAssistantModel: true }),
                ...(contextTokens === undefined ? {} : { contextTokens, hasAssistantContext: true }),
            });

            return;
        }

        if (agentId !== undefined) {
            const existingByAgent = this.pendingAssistantStatsByAgentId.get(agentId);

            this.pendingAssistantStatsByAgentId.set(agentId, {
                model: model ?? existingByAgent?.model,
                contextTokens: contextTokens ?? existingByAgent?.contextTokens,
            });
        }

        if (parentToolUseId !== null) {
            const existingByTool = this.pendingAssistantStats.get(parentToolUseId);

            this.pendingAssistantStats.set(parentToolUseId, {
                model: model ?? existingByTool?.model,
                contextTokens: contextTokens ?? existingByTool?.contextTokens,
            });
        }
    }

    private readSystem(message: CliSystemMessage): void {
        const taskId = message.task_id;

        if (message.subtype === 'init') {
            this.isReplying = true;
            this.reportsLifecycle = message.capabilities?.includes(LIFECYCLE_CAPABILITY) === true;
            this.setMainModel(message.model);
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

    private resolveSubagentMetadata(params: {
        taskId: string;
        subagentType: string | undefined;
        launchMeta: ToolLaunchMeta | undefined;
        messageModel: string | undefined;
        messageEffort: string | undefined;
        existing: Subagent | undefined;
        pendingStats: PendingAssistantStats | undefined;
    }): { model?: string | undefined; effort?: string | undefined; hasAssistantModel: boolean } {
        const { taskId, subagentType, launchMeta, messageModel, messageEffort, existing, pendingStats } = params;
        const effectiveType = subagentType ?? launchMeta?.subagentType ?? existing?.subagentType;
        const isFork = effectiveType === FORK_SUBAGENT_TYPE;
        const helperDef = effectiveType === undefined ? undefined : this.helperAgents[effectiveType];
        const helperModel = readModelValue(helperDef?.model);
        const helperEffort = readOptionalString(helperDef?.effort);
        const resolvedLaunchModel = this.pendingResolvedModels.get(taskId);

        this.pendingResolvedModels.delete(taskId);

        const assistantModel = pendingStats?.model ?? (existing?.hasAssistantModel ? existing.model : undefined);
        const hasAssistantModel = assistantModel !== undefined;

        if (isFork) {
            // Forks always inherit the main model and effort and ignore Agent tool model/effort overrides.
            const forkLaunchModel = launchMeta === undefined ? undefined : resolvedLaunchModel;
            const model = assistantModel ?? forkLaunchModel ?? messageModel ?? existing?.model ?? this.mainModel;
            const effort = messageEffort ?? existing?.effort ?? this.mainEffort;

            return { model, effort, hasAssistantModel };
        }

        if (launchMeta !== undefined) {
            // Launched in this process via Agent/Task. Explicit overrides take precedence over helper definitions,
            // and omitting both inherits the main model and main effort.
            const explicitModel = launchMeta.model ?? helperModel;
            const model = assistantModel ?? resolvedLaunchModel ?? messageModel ?? explicitModel ?? existing?.model ?? this.mainModel;
            const inheritedEffort = explicitModel === undefined ? this.mainEffort : undefined;
            const effort = messageEffort ?? launchMeta.effort ?? helperEffort ?? existing?.effort ?? inheritedEffort;

            return { model, effort, hasAssistantModel };
        }

        // Resumed via SendMessage or reported via background_tasks_changed before task_started.
        const remembered = this.rememberedSubagentMeta.get(taskId);
        const diskMeta = this.readSubagentMeta?.(taskId);
        const diskModel = diskMeta?.model === 'inherit' ? this.mainModel : readModelValue(diskMeta?.model);
        const diskEffort = readOptionalString(diskMeta?.effort);
        const model = assistantModel ?? resolvedLaunchModel ?? existing?.model ?? messageModel ?? helperModel ?? remembered?.model ?? diskModel;
        const effort = existing?.effort ?? messageEffort ?? helperEffort ?? remembered?.effort ?? diskEffort;

        return { model, effort, hasAssistantModel };
    }

    // The start, the move to the background, metadata updates and the end of one subagent.
    private readSubagent(taskId: string, message: CliSystemMessage): void {
        const status = message.patch?.status;
        const subagent = this.runningSubagents.get(taskId);

        if (message.subtype === 'task_started' && message.task_type === SUBAGENT_TASK_TYPE) {
            const toolUseId = message.tool_use_id;
            const launchMeta = toolUseId === undefined ? undefined : this.toolLaunchMeta.get(toolUseId);
            const pendingByAgent = this.pendingAssistantStatsByAgentId.get(taskId);
            const pendingByTool = toolUseId === undefined ? undefined : this.pendingAssistantStats.get(toolUseId);
            const pendingStats: PendingAssistantStats | undefined = pendingByAgent === undefined && pendingByTool === undefined
                ? undefined
                : {
                        model: pendingByAgent?.model ?? pendingByTool?.model,
                        contextTokens: pendingByAgent?.contextTokens ?? pendingByTool?.contextTokens,
                    };

            this.pendingAssistantStatsByAgentId.delete(taskId);

            if (toolUseId !== undefined) {
                this.taskIdByToolUseId.set(toolUseId, taskId);
                this.pendingAssistantStats.delete(toolUseId);
            }

            const subagentType = readOptionalString(message.subagent_type) ?? launchMeta?.subagentType ?? subagent?.subagentType;
            const resolved = this.resolveSubagentMetadata({
                taskId,
                subagentType,
                launchMeta,
                messageModel: readModelValue(message.model),
                messageEffort: readOptionalString(message.effort),
                existing: subagent,
                pendingStats,
            });
            const contextTokens = pendingStats?.contextTokens ?? subagent?.contextTokens;

            this.endedSubagentIds.delete(taskId);
            this.runningSubagents.set(taskId, {
                id: taskId,
                description: describeTask(message.description, 'Subagent'),
                startedAt: subagent?.startedAt ?? Date.now(),
                isInBackground: message.is_backgrounded === true,
                parentId: message.parent_task_id,
                toolUseId: toolUseId ?? subagent?.toolUseId,
                subagentType,
                hasAssistantModel: resolved.hasAssistantModel,
                hasAssistantContext: pendingStats?.contextTokens !== undefined || subagent?.hasAssistantContext === true,
                ...(resolved.model === undefined ? {} : { model: resolved.model }),
                ...(resolved.effort === undefined ? {} : { effort: resolved.effort }),
                ...(contextTokens === undefined ? {} : { contextTokens }),
            });
        }

        if (message.subtype === 'task_updated' && subagent !== undefined) {
            const nextModel = readModelValue(message.patch?.model) ?? subagent.model;
            const nextEffort = readOptionalString(message.patch?.effort) ?? subagent.effort;
            const isInBackground = message.patch?.is_backgrounded === true ? true : subagent.isInBackground;

            this.endedSubagentIds.delete(taskId);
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
            const pendingByAgent = this.pendingAssistantStatsByAgentId.get(taskId);
            const model = pendingByAgent?.model ?? (existing?.hasAssistantModel ? existing.model : undefined) ?? readModelValue(message.model) ?? existing?.model;
            const effort = readOptionalString(message.effort) ?? existing?.effort;
            const contextTokens = pendingByAgent?.contextTokens ?? existing?.contextTokens;

            this.pendingAssistantStatsByAgentId.delete(taskId);

            this.runningBackgroundTasks.set(taskId, {
                id: taskId,
                description: existing?.description ?? describeTask(message.description, 'Background work'),
                startedAt: existing?.startedAt ?? Date.now(),
                hasAssistantModel: pendingByAgent?.model !== undefined || existing?.hasAssistantModel === true,
                hasAssistantContext: pendingByAgent?.contextTokens !== undefined || existing?.hasAssistantContext === true,
                ...(model === undefined ? {} : { model }),
                ...(effort === undefined ? {} : { effort }),
                ...(contextTokens === undefined ? {} : { contextTokens }),
            });
        }

        if (message.subtype === 'task_updated' && existing !== undefined) {
            const nextModel = readModelValue(message.patch?.model) ?? existing.model;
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
            this.endedSubagentIds.delete(taskId);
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
            const pendingByAgent = this.pendingAssistantStatsByAgentId.get(task.task_id);

            this.pendingAssistantStatsByAgentId.delete(task.task_id);

            const model = pendingByAgent?.model ?? (known?.hasAssistantModel ? known.model : undefined) ?? readModelValue(task.model) ?? known?.model;
            const effort = readOptionalString(task.effort) ?? known?.effort;
            const contextTokens = pendingByAgent?.contextTokens ?? known?.contextTokens;

            this.runningBackgroundTasks.set(task.task_id, {
                id: task.task_id,
                description: known?.description ?? describeTask(task.description, 'Background work'),
                startedAt: known?.startedAt ?? task.start_time ?? Date.now(),
                hasAssistantModel: pendingByAgent?.model !== undefined || known?.hasAssistantModel === true,
                hasAssistantContext: pendingByAgent?.contextTokens !== undefined || known?.hasAssistantContext === true,
                ...(model === undefined ? {} : { model }),
                ...(effort === undefined ? {} : { effort }),
                ...(contextTokens === undefined ? {} : { contextTokens }),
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
            const pendingByAgent = this.pendingAssistantStatsByAgentId.get(task.task_id);

            this.pendingAssistantStatsByAgentId.delete(task.task_id);

            const subagentType = readOptionalString(task.subagent_type) ?? known?.subagentType;
            const resolved = known === undefined
                ? this.resolveSubagentMetadata({
                        taskId: task.task_id,
                        subagentType,
                        launchMeta: undefined,
                        messageModel: readModelValue(task.model),
                        messageEffort: readOptionalString(task.effort),
                        existing: undefined,
                        pendingStats: pendingByAgent,
                    })
                : {
                        model: pendingByAgent?.model ?? known.model ?? readModelValue(task.model),
                        effort: known.effort ?? readOptionalString(task.effort),
                        hasAssistantModel: pendingByAgent?.model !== undefined || known.hasAssistantModel,
                    };
            const contextTokens = pendingByAgent?.contextTokens ?? known?.contextTokens;

            this.runningSubagents.set(task.task_id, {
                id: task.task_id,
                description: known?.description ?? describeTask(task.description, 'Subagent'),
                startedAt: known?.startedAt ?? task.start_time ?? Date.now(),
                isInBackground: true,
                parentId: known?.parentId ?? task.parent_task_id,
                toolUseId: known?.toolUseId,
                subagentType,
                hasAssistantModel: resolved.hasAssistantModel,
                hasAssistantContext: pendingByAgent?.contextTokens !== undefined || known?.hasAssistantContext === true,
                ...(resolved.model === undefined ? {} : { model: resolved.model }),
                ...(resolved.effort === undefined ? {} : { effort: resolved.effort }),
                ...(contextTokens === undefined ? {} : { contextTokens }),
            });
        });
    }

    private removeSubagent(taskId: string): void {
        const existing = this.runningSubagents.get(taskId);

        if (existing !== undefined && (existing.model !== undefined || existing.effort !== undefined)) {
            this.rememberedSubagentMeta.set(taskId, {
                model: existing.model,
                effort: existing.effort,
            });
        }

        this.endedSubagentIds.add(taskId);

        if (existing?.toolUseId !== undefined) {
            this.taskIdByToolUseId.delete(existing.toolUseId);
            this.toolLaunchMeta.delete(existing.toolUseId);
            this.pendingAssistantStats.delete(existing.toolUseId);
        }

        this.pendingAssistantStatsByAgentId.delete(taskId);
        this.pendingResolvedModels.delete(taskId);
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
export type { CliWorkOptions };
