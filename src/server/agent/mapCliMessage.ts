import type { AgentEvent } from './AgentEvent.ts';

// The lines the claude CLI writes in stream-json mode. Only the fields the turn reads are typed.
interface CliTextBlock {
    type: 'text';
    text: string;
}

interface CliToolUseBlock {
    type: 'tool_use';
    id: string;
    name: string;
    input: unknown;
}

// Reasoning, or a progress update: words for the person, which newer models put in front of a tool call.
interface CliThinkingBlock {
    type: 'thinking';
    thinking: string;
}

// Other block kinds carry nothing the turn shows.
interface CliOtherBlock {
    type: 'other';
}

type CliAssistantBlock = CliTextBlock | CliThinkingBlock | CliToolUseBlock | CliOtherBlock;

interface CliToolResultPart {
    type: 'text';
    text: string;
}

interface CliToolResultBlock {
    type: 'tool_result';
    tool_use_id: string;
    content?: string | (CliToolResultPart | CliOtherBlock)[] | undefined;
    is_error?: boolean | undefined;
}

type CliUserBlock = CliToolResultBlock | CliOtherBlock;

type CliMessage
    = | CliSystemMessage
        | CliStreamEventMessage
        | CliAssistantMessage
        | CliUserMessage
        | CliResultMessage
        | CliRateLimitMessage
        | CliCommandLifecycleMessage
        | CliControlResponseMessage
        | { type: 'other' };

interface CliControlResponseMessage {
    type: 'control_response';
    response: {
        subtype: 'success' | 'error';
        request_id: string;
        response?: { added?: string[] | undefined; removed?: string[] | undefined; errors?: Record<string, string> | undefined; model?: string | undefined } | undefined;
        error?: string | undefined;
    };
}

interface CliSystemMessage {
    type: 'system';
    subtype: string;
    session_id?: string | undefined;
    model?: string | undefined;
    // What the CLI can do, on the init message.
    capabilities?: string[] | undefined;
    // Every background task that runs now, on background_tasks_changed.
    tasks?: CliBackgroundTask[] | undefined;
    // One task, on task_started, task_updated and task_notification.
    task_id?: string | undefined;
    tool_use_id?: string | undefined;
    is_backgrounded?: boolean | undefined;
    owned_by_subagent?: boolean | undefined;
    parent_task_id?: string | undefined;
    task_type?: string | undefined;
    subagent_type?: string | undefined;
    description?: string | undefined;
    effort?: string | undefined;
    usage?: { total_tokens?: number | undefined; tool_uses?: number | undefined; duration_ms?: number | undefined } | undefined;
    patch?: { is_backgrounded?: boolean | undefined; status?: string | undefined; model?: string | undefined; effort?: string | undefined } | undefined;
}

interface CliBackgroundTask {
    task_id: string;
    task_type?: string | undefined;
    subagent_type?: string | undefined;
    description?: string | undefined;
    // In epoch milliseconds.
    start_time?: number | undefined;
    parent_task_id?: string | undefined;
    model?: string | undefined;
    effort?: string | undefined;
    // True for a task that is no activity, such as a watcher the CLI starts by itself.
    ambient?: boolean | undefined;
}

// Where a message with a uuid is: queued, started once the agent reads it, then completed or cancelled.
interface CliCommandLifecycleMessage {
    type: 'command_lifecycle';
    command_uuid: string;
    state: string;
}

interface CliStreamEventMessage {
    type: 'stream_event';
    // Present on subagent stream events. Null or omitted for the main agent.
    parent_tool_use_id?: string | null | undefined;
    agent_id?: string | undefined;
    event: { type: 'content_block_delta'; delta: { type: 'text_delta'; text: string } | { type: 'other' } } | { type: 'other' };
}

interface CliUsage {
    input_tokens?: number | undefined;
    cache_creation_input_tokens?: number | undefined;
    cache_read_input_tokens?: number | undefined;
}

interface CliAssistantMessage {
    type: 'assistant';
    error?: string | undefined;
    // Set on the messages of a helper agent. Only the main turn's messages size the main context.
    parent_tool_use_id?: string | null | undefined;
    // The running subagent's task_id. Present on both fresh and SendMessage-resumed subagents.
    agent_id?: string | undefined;
    // How the CLI asked for the thinking blocks of this message. With 'updates' the reasoning comes back empty.
    thinking_display?: string | null | undefined;
    message: { content: CliAssistantBlock[]; model?: string | undefined; usage?: CliUsage | undefined };
}

interface CliUserMessage {
    type: 'user';
    message: { content: string | CliUserBlock[] };
    // Structured metadata the CLI attaches to tool results, such as Agent's agentId and resolvedModel.
    tool_use_result?: unknown;
}

interface CliModelUsageEntry {
    contextWindow?: number | undefined;
}

interface CliSuccessResult {
    type: 'result';
    subtype: 'success';
    is_error: boolean;
    result: string;
    total_cost_usd: number;
    duration_ms: number;
    api_error_status?: number | null | undefined;
    modelUsage?: Record<string, CliModelUsageEntry> | undefined;
    // Sends the CLI still holds for a later result in the same process. An older CLI leaves it out.
    queued_turn_count?: number | undefined;
}

interface CliErrorResult {
    type: 'result';
    subtype: 'error_max_turns' | 'error_max_budget_usd' | 'error_during_execution';
    is_error: boolean;
    errors: string[];
    total_cost_usd: number;
    duration_ms: number;
    modelUsage?: Record<string, CliModelUsageEntry> | undefined;
}

type CliResultMessage = CliSuccessResult | CliErrorResult;

interface CliRateLimitMessage {
    type: 'rate_limit_event';
    rate_limit_info: { status: 'allowed' | 'allowed_warning' | 'rejected'; resetsAt?: number | undefined };
}

const MAX_TOOL_OUTPUT_LENGTH = 500;

// With this display, every thinking block that has text is a progress update for the person, and never reasoning. With any other
// display nothing tells the two apart, so the block stays hidden.
// See https://platform.claude.com/docs/en/build-with-claude/thinking/progress-updates/reference
const UPDATES_DISPLAY = 'updates';

// The CLI's own list of usage limit messages. A new wording from Anthropic can slip past it.
const USAGE_LIMIT_ERROR_PREFIXES: readonly string[] = [
    'You\'ve hit your',
    'You\'ve reached your',
    'You\'re out of usage credits',
    'Your org is out of usage · add funds to continue',
    'Your org is out of usage · contact your admin',
    'Your seat type doesn\'t include usage credits',
    'Your seat type doesn\'t include usage',
    'Your usage allocation has been disabled by your admin',
    'Your group\'s usage limit is set to $0',
    'Fable 5 requires usage credits',
    'You\'re out of extra usage',
    'Your seat type doesn\'t include extra usage',
];

function mapCliMessage(message: CliMessage): AgentEvent[] {
    switch (message.type) {
        case 'system':
            return message.subtype === 'init' && message.session_id !== undefined
                ? [{ type: 'session', sessionId: message.session_id, ...(message.model === undefined ? {} : { model: message.model }) }]
                : [];
        case 'stream_event':
            return mapStreamEvent(message);
        case 'assistant':
            return mapAssistantMessage(message);
        case 'user':
            return mapUserMessage(message);
        case 'result':
            return mapResultMessage(message);
        case 'rate_limit_event':
            return mapRateLimitInfo(message.rate_limit_info);
        default:
            return [];
    }
}

function mapStreamEvent(message: CliStreamEventMessage): AgentEvent[] {
    const { event } = message;

    if (event.type !== 'content_block_delta' || event.delta.type !== 'text_delta') {
        return [];
    }

    return [{ type: 'text_delta', text: event.delta.text }];
}

function mapAssistantMessage(message: CliAssistantMessage): AgentEvent[] {
    // An errored turn carries the error text as an assistant message. Skip it
    // here, because the result message reports the same failure once.
    if (message.error !== undefined) {
        return [];
    }

    // What a subagent writes is for the main agent, which reports it. Only its tools show, as signs of life.
    const isSubagent = (message.parent_tool_use_id ?? null) !== null;
    const showsUpdates = !isSubagent && message.thinking_display === UPDATES_DISPLAY;
    const blocks = isSubagent ? message.message.content.filter(block => block.type !== 'text') : message.message.content;
    const blockEvents = blocks.map(block => mapAssistantBlock(block, showsUpdates));

    return blockEvents.flat();
}

function mapAssistantBlock(block: CliAssistantBlock, showsUpdates: boolean): AgentEvent[] {
    switch (block.type) {
        case 'text':
            return [{ type: 'text', text: block.text }];
        case 'thinking':
            return showsUpdates && block.thinking.trim() !== '' ? [{ type: 'text', text: block.thinking.trim() }] : [];
        case 'tool_use':
            return [{ type: 'tool_started', toolUseId: block.id, toolName: block.name, input: block.input }];
        default:
            return [];
    }
}

function mapUserMessage(message: CliUserMessage): AgentEvent[] {
    const content = message.message.content;

    if (typeof content === 'string') {
        return [];
    }

    const blockEvents = content.map(mapUserBlock);

    return blockEvents.flat();
}

function mapUserBlock(block: CliUserBlock): AgentEvent[] {
    if (block.type !== 'tool_result') {
        return [];
    }

    const output = summarizeToolResult(block.content);

    return [{ type: 'tool_finished', toolUseId: block.tool_use_id, isError: block.is_error === true, output }];
}

function summarizeToolResult(content: CliToolResultBlock['content']): string {
    const fullText = extractToolResultText(content);

    return fullText.slice(0, MAX_TOOL_OUTPUT_LENGTH);
}

function extractToolResultText(content: CliToolResultBlock['content']): string {
    if (typeof content === 'string') {
        return content;
    }

    if (content === undefined) {
        return '';
    }

    const textParts = content.flatMap(part => (part.type === 'text' ? [part.text] : []));

    return textParts.join('\n');
}

function mapResultMessage(message: CliResultMessage): AgentEvent[] {
    if (message.subtype === 'success' && !message.is_error) {
        return [{ type: 'turn_finished', costUsd: message.total_cost_usd, durationMs: message.duration_ms }];
    }

    // The CLI stops a turn at its step or spending limit and reports it as its own subtype, not as an error text.
    if (message.subtype === 'error_max_turns') {
        return [{ type: 'turn_limit', limit: 'steps' }];
    }

    if (message.subtype === 'error_max_budget_usd') {
        return [{ type: 'turn_limit', limit: 'spending' }];
    }

    // The result has no typed usage limit field. Usage limit errors show up
    // as text, so this matches the CLI's own list of usage limit messages.
    // Heuristic: a new wording from Anthropic can slip past it.
    const errorDetail = message.subtype === 'success' ? message.result : message.errors.join('\n');
    const errorText = errorDetail || 'The turn ended with an error.';

    // The CLI sets api_error_status to 429 on a limit. The text check is the fallback for results without it.
    const apiStatus = message.subtype === 'success' ? message.api_error_status : undefined;
    const isUsageLimit = apiStatus === 429 || isUsageLimitText(errorText);

    return [{ type: 'turn_error', message: errorText, isUsageLimit }];
}

// The CLI puts its API error line in front of the limit text, so that line is removed before the prefix check.
const CLI_RATE_LIMIT_PREFIX = /^API Error: Request rejected \(429\) · /;

function isUsageLimitText(text: string): boolean {
    const limitText = text.replace(CLI_RATE_LIMIT_PREFIX, '');

    return USAGE_LIMIT_ERROR_PREFIXES.some(prefix => limitText.startsWith(prefix));
}

function mapRateLimitInfo(rateLimitInfo: CliRateLimitMessage['rate_limit_info']): AgentEvent[] {
    // The CLI sends resetsAt in unix epoch seconds. Our events use milliseconds.
    const resetsAtOption = rateLimitInfo.resetsAt === undefined
        ? {}
        : { resetsAt: rateLimitInfo.resetsAt * 1000 };

    return [{ type: 'rate_limit', status: rateLimitInfo.status, ...resetsAtOption }];
}

// The tokens the model read in one call of the main turn, which is the size of the context at that call. Cached tokens count too.
// A helper agent's call is left out, since its context is its own.
function contextTokensOf(message: CliMessage): number | undefined {
    if (message.type !== 'assistant' || (message.parent_tool_use_id ?? null) !== null || message.agent_id !== undefined) {
        return undefined;
    }

    const usage = message.message.usage;

    if (usage === undefined) {
        return undefined;
    }

    return (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
}

// Reads the context window reported by the CLI's result.modelUsage for the main model, without guessing.
function contextWindowOf(message: CliMessage, mainModel?: string): number | undefined {
    if (message.type !== 'result' || message.modelUsage === undefined) {
        return undefined;
    }

    const entries = Object.entries(message.modelUsage)
        .filter((entry): entry is [string, { contextWindow: number }] => typeof entry[1].contextWindow === 'number' && Number.isFinite(entry[1].contextWindow) && entry[1].contextWindow > 0);

    if (mainModel !== undefined) {
        const matched = entries.find(([modelName]) => modelName === mainModel);

        if (matched !== undefined) {
            return matched[1].contextWindow;
        }
    }

    return entries.length === 1 ? entries[0]?.[1].contextWindow : undefined;
}

// A turn ends with a result, so the context size and window of its last call go on that event.
function withContextTokens(agentEvent: AgentEvent, contextTokens: number | undefined, contextWindow?: number): AgentEvent {
    if (agentEvent.type !== 'turn_finished') {
        return agentEvent;
    }

    const tokenOption = contextTokens === undefined ? {} : { contextTokens };
    const windowOption = contextWindow === undefined ? {} : { contextWindow };

    return contextTokens === undefined && contextWindow === undefined ? agentEvent : { ...agentEvent, ...tokenOption, ...windowOption };
}

function rememberResetsAt(agentEvent: AgentEvent, previousResetsAt: number | undefined): number | undefined {
    if (agentEvent.type === 'rate_limit' && agentEvent.resetsAt !== undefined) {
        return agentEvent.resetsAt;
    }

    return previousResetsAt;
}

function withResetsAt(agentEvent: AgentEvent, latestResetsAt: number | undefined): AgentEvent {
    if (agentEvent.type !== 'turn_error' || !agentEvent.isUsageLimit || latestResetsAt === undefined) {
        return agentEvent;
    }

    return { ...agentEvent, resetsAt: latestResetsAt };
}

export { USAGE_LIMIT_ERROR_PREFIXES, contextTokensOf, contextWindowOf, mapCliMessage, rememberResetsAt, withContextTokens, withResetsAt };
export type { CliBackgroundTask, CliControlResponseMessage, CliMessage, CliSystemMessage };
