import type { RunningBackgroundTask, RunningSubagent } from '../../shared/chatTypes.ts';

interface TextDeltaEvent {
    type: 'text_delta';
    text: string;
}

interface TextEvent {
    type: 'text';
    text: string;
}

interface ToolStartedEvent {
    type: 'tool_started';
    toolUseId: string;
    toolName: string;
    input: unknown;
}

interface ToolFinishedEvent {
    type: 'tool_finished';
    toolUseId: string;
    isError: boolean;
    output: string;
}

interface SessionEvent {
    type: 'session';
    sessionId: string;
    // The real name of the model, when the engine reports it.
    model?: string;
}

// Live model or effort reported by the CLI during a turn (for example after a runtime switch or assistant message).
interface RuntimeEvent {
    type: 'runtime';
    model?: string | undefined;
    effort?: string | null | undefined;
}

interface TurnFinishedEvent {
    type: 'turn_finished';
    costUsd?: number;
    durationMs?: number;
    // The input tokens of the last model call of the turn, which is the size of the context at that call.
    contextTokens?: number;
    // The context window size reported by the provider CLI for the turn's model.
    contextWindow?: number;
}

interface TurnErrorEvent {
    type: 'turn_error';
    message: string;
    isUsageLimit: boolean;
    resetsAt?: number;
}

interface RateLimitEvent {
    type: 'rate_limit';
    status: 'allowed' | 'allowed_warning' | 'rejected';
    resetsAt?: number;
}

// The CLI stopped the turn at the step limit or at the spending limit it was given.
interface TurnLimitEvent {
    type: 'turn_limit';
    limit: 'steps' | 'spending';
}

// The model made an image, such as with the image generation of Codex. The chat shows it as a shared file.
interface ImageEvent {
    type: 'image';
    // The image file as base64. The chat checks that it is a PNG, JPEG or WebP image.
    data: string;
}

// The CLI sent a message that shows the turn is alive, such as tool progress or a retry. Nothing is shown or stored.
interface ActivityEvent {
    type: 'activity';
}

// The subagents that work now and the other work that goes on beside the reply, such as a command in the background. Sent when
// it changes. While isReplying is false the agent has nothing to say until some of it ends or a new message comes.
interface BackgroundWorkEvent {
    type: 'background_work';
    // The background work that is no subagent.
    tasks: string[];
    // Structured background tasks with ids, start times and optional live metadata.
    taskItems?: RunningBackgroundTask[] | undefined;
    // An engine whose CLI does not report its subagents leaves this out.
    subagents?: RunningSubagent[] | undefined;
    isReplying: boolean;
}

/**
 * Render either text_delta or text, never both. The text event arrives after
 * the text_delta events of the same block and repeats their content in full,
 * so showing both doubles the output.
 */
type AgentEvent
    = | TextDeltaEvent
        | TextEvent
        | ToolStartedEvent
        | ToolFinishedEvent
        | SessionEvent
        | RuntimeEvent
        | TurnFinishedEvent
        | TurnErrorEvent
        | RateLimitEvent
        | TurnLimitEvent
        | ImageEvent
        | ActivityEvent
        | BackgroundWorkEvent;

export type {
    AgentEvent,
    BackgroundWorkEvent,
    ImageEvent,
    RateLimitEvent,
    RuntimeEvent,
    SessionEvent,
    TextDeltaEvent,
    TextEvent,
    ToolFinishedEvent,
    ToolStartedEvent,
    TurnErrorEvent,
    TurnFinishedEvent,
    TurnLimitEvent,
};
