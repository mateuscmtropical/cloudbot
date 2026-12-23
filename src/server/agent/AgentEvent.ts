import type { RunningSubagent } from '../../shared/chatTypes.ts';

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

interface TurnFinishedEvent {
    type: 'turn_finished';
    costUsd?: number;
    durationMs?: number;
    // The input tokens of the last model call of the turn, which is the size of the context at that call.
    contextTokens?: number;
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
    SessionEvent,
    TextDeltaEvent,
    TextEvent,
    ToolFinishedEvent,
    ToolStartedEvent,
    TurnErrorEvent,
    TurnFinishedEvent,
    TurnLimitEvent,
};
