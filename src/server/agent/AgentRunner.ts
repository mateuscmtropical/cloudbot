import type { AgentEvent } from './AgentEvent.ts';
import type { PermissionMode } from '../../shared/permissionModes.ts';
import type { ProviderAccountId } from '../providers/providerAccounts.ts';
import type { LoopbackTool } from './createLoopbackToolServer.ts';

// A helper agent of the main turn, written to the CLI as one entry of its --agents file.
interface AgentDefinition {
    description: string;
    prompt: string;
    model?: string | undefined;
    tools?: string[] | undefined;
    disallowedTools?: string[] | undefined;
    effort?: string | undefined;
}

// A remote MCP server of the owner or the local ai-memory server, written to the CLI as one entry of its MCP config.
type McpServerConfig
    = | { type?: 'stdio' | undefined; command: string; args?: string[] | undefined; env?: Record<string, string> | undefined }
        | { type: 'http' | 'sse'; url: string; headers?: Record<string, string> | undefined };

type TurnImageMediaType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

interface TurnImage {
    mediaType: TurnImageMediaType;
    data: string;
}

interface ToolCall {
    toolName: string;
    input: unknown;
    // The CLI did not ask about this call. The hook of agy sends every call, so in Auto only the calls that always ask get a card.
    isUnasked?: true;
}

// isAllowed false refuses the call. The reason goes to the model.
// isOwnerDenial marks the owner's own Deny. Only that refusal holds for the same call again in the turn.
type ToolCallDecision = { isAllowed: true } | { isAllowed: false; reason: string; isOwnerDenial?: boolean };

interface TurnRequest {
    botId: string;
    // Runs this turn on a provider account the owner chose for the work, with this model and effort. Unset uses the bot's provider.
    provider?: ProviderAccountId;
    workspaceDir: string;
    prompt: string;
    // The prompt starts with a slash command of the CLI, so an engine must not put text in front of it.
    isCommand?: boolean;
    sessionId?: string;
    // A model id, or null for a provider default. Unset keeps the engine default.
    model?: string | null;
    // An effort id, or null for a provider default. Unset keeps the engine default.
    effort?: string | null;
    // Saved provider defaults let an engine restore a choice after its process restarts.
    providerDefaultModel?: string | null;
    providerDefaultEffort?: string | null;
    // Rejects an engine catalog response that belongs to an older provider auth method.
    providerModelRevision?: number;
    // Helper agents the main turn can hand work to. Each has its own model and tools.
    agents?: Record<string, AgentDefinition>;
    systemPrompt?: string;
    // Connected remote MCP servers and, on non-helper turns when available, the local ai-memory server under "memory".
    mcpServers?: Record<string, McpServerConfig>;
    // MCP server names that may attach dynamically during the turn, so permission rules cover them from the start.
    dynamicMcpServerNames?: string[];
    // Bot tools served over the loopback MCP endpoint. The CLI calls them.
    tools?: LoopbackTool[];
    allowedTools?: string[];
    // Tools the owner blocked. The CLI refuses them even when allowedTools names them.
    disallowedTools?: string[];
    // How freely the CLI runs tools. Unset asks, as a turn no owner chose a mode for should.
    permissionMode?: PermissionMode;
    // Called before each tool call. It may wait, for example for the owner. The signal fires when the turn stops.
    reviewToolCall?: (call: ToolCall, signal: AbortSignal) => Promise<ToolCallDecision>;
    images?: TurnImage[];
    additionalDirectories?: string[];
    // The most agent steps the turn may take. Unset means no limit. The CLI stops the turn at it.
    maxSteps?: number;
    // The most the turn may spend, in estimated US dollars. Unset means no limit. The CLI stops the turn at it.
    maxSpendUsd?: number;
    // Variables added to the agent's environment for this turn, such as the GitHub proxy addresses. Only the server sets them.
    extraEnvironment?: Record<string, string>;
    // The chat hands the running turn new messages of the owner through it. Unset keeps every new message in the queue.
    inbox?: TurnInbox;
    abortSignal: AbortSignal;
}

// A message for a turn that already runs.
interface TurnMessage {
    text: string;
    images?: TurnImage[] | undefined;
    // The message must start a reply of its own and never join one that is being written. The engine refuses it while the agent replies.
    startsReply?: boolean | undefined;
    // Called once the agent has read the message. A message that was never read goes back to the queue when the turn ends.
    onRead?: (() => void) | undefined;
}

// An engine that can take a message in the middle of a turn sets deliver while its input is open, and clears it when the input
// closes. deliver returns false when the turn can no longer take the message, so the chat queues it instead. An engine that
// must wait for an answer returns a promise.
interface TurnInbox {
    deliver?: ((message: TurnMessage) => boolean | Promise<boolean>) | undefined;
    // True when a slash command given to deliver runs as a command. Without it a command waits for the next turn.
    takesCommands?: boolean | undefined;
    // The chat sets it. The engine calls it when it has set deliver, so the messages that wait go in at once.
    onOpen?: (() => void) | undefined;
    // Ends the reply that is being written and keeps the background work. It returns false when there is no reply to end or no
    // background work to keep, and the chat then stops the whole turn.
    pauseReply?: (() => boolean) | undefined;
    // Attaches or updates an MCP server on a live CLI process without stopping it or its background work.
    // Resolves true only when the CLI confirms the server attached without error.
    attachMcpServer?: ((name: string, config: McpServerConfig) => Promise<boolean>) | undefined;
    // Stops one running subagent or background task by its task id without stopping the main turn or other tasks.
    stopTask?: ((taskId: string) => boolean) | undefined;
    // Changes the main turn's model on a live CLI process without stopping it or changing running subagents.
    // Pass null to reset to the provider default. Resolves to the active model reported by the CLI, or undefined on failure.
    setModel?: ((model: string | null) => Promise<string | undefined>) | undefined;
    // Changes the main turn's effort level on a live CLI process without stopping it or changing running subagents.
    // Resolves true when confirmed by the CLI, or false when the change cannot be applied live.
    setEffort?: ((effort: string | null) => Promise<boolean>) | undefined;
}

interface AgentRunner {
    runTurn(request: TurnRequest): AsyncIterable<AgentEvent>;
    // Shortens the session of the request, so the next turn starts from less context. The request needs a session id, and
    // its prompt is not sent. The promise rejects when the compaction fails. Only the engines with a compact command have it.
    compactSession?(request: TurnRequest): Promise<void>;
    // Asks the CLI for its slash commands without a turn and keeps them in the model catalogs. It rejects when the CLI fails.
    loadCommands?(): Promise<void>;
}

export type { AgentDefinition, AgentRunner, McpServerConfig, ToolCall, ToolCallDecision, TurnImage, TurnImageMediaType, TurnInbox, TurnMessage, TurnRequest };
