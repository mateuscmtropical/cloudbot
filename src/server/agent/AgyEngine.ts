import type { ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';

import { z } from 'zod/v4';

import { namesProtectedFolder, toReviewedCall } from './AcpEngine.ts';
import type { AcpLaunch } from './AcpEngine.ts';
import type { AgentEvent } from './AgentEvent.ts';
import { childPath } from '../childEnvironment.ts';
import type { AgentRunner, ToolCall, ToolCallDecision, TurnRequest } from './AgentRunner.ts';
import type { LoopbackTool, LoopbackToolServer, OwnToolCall } from './createLoopbackToolServer.ts';
import { AI_MEMORY_SERVER_NAME, AI_MEMORY_URL_ENV, normalizeAiMemoryToolCall } from '../../shared/aiMemory.ts';
import { PROFILE_SERVER_NAME } from './createProfileToolServer.ts';
import { prepareAgentWorkspace } from './prepareAgentWorkspace.ts';
import { toAgyModel } from './readAgyModelCatalog.ts';
import { AGY_PROTECTED_REASON, readRecord, readString, toAgyCall } from './reviewAgyCall.ts';
import type { CliModelList } from '../providers/CliModelList.ts';

interface AgyEngineOptions {
    // The name the chat shows, such as Gemini.
    label: string;
    // The root-owned wrapper and its arguments that start agy in headless stream-json mode, see docker/cloudbot-provider.
    command: string;
    args: string[];
    launch: AcpLaunch;
    loopback: LoopbackToolServer;
    // Folders agy loads its sign-in, hooks and config from. A call that names one is refused without a review.
    protectedFolders: string[];
    // The models agy lists now. Without a list no model name is sent, and agy runs its own default.
    models?: Pick<CliModelList, 'read'> | undefined;
    // Reads the slash commands agy offers and keeps them for the message box.
    loadCommands?: (() => Promise<void>) | undefined;
}

// The part of a JSON schema the tool list reads.
interface JsonSchemaNode {
    type?: string | string[];
    enum?: unknown[];
    const?: unknown;
    anyOf?: JsonSchemaNode[];
    oneOf?: JsonSchemaNode[];
    items?: JsonSchemaNode;
    properties?: Record<string, JsonSchemaNode>;
    required?: string[];
}

interface AgyStep {
    step_index?: number;
    state?: string;
    step_type?: string;
    tool_name?: string;
    text_delta?: string;
    tool_info?: { name?: string; parameters?: unknown; output?: unknown; error?: { message?: string } };
}

interface AgyResult {
    status?: string;
    response?: string;
    error?: string;
}

interface AgyLine {
    event?: string;
    conversation_id?: string;
    step_update?: AgyStep;
    result?: AgyResult;
}

// agy services that would act outside the turn or outside CloudBot, like its schedules, workflows, messages and
// subagents, which run on their own. CloudBot refuses them, as it does the same Claude CLI services.
const REFUSED_TOOLS = new Set([
    'schedule', 'manage_task', 'run_workflow', 'send_message', 'manage_inbox', 'list_plugin_accounts', 'search_marketplace',
    'define_subagent', 'invoke_subagent', 'manage_subagents', 'browser_subagent', 'delete_knowledge',
]);
const REFUSED_REASON = 'CloudBot does not allow this agy service. Use CloudBot routines and tools instead.';
const MEMORY_UNAVAILABLE_REASON = 'The memory server is not enabled for this turn.';
const REVIEW_FAILED_REASON = 'CloudBot could not review this call, so it was refused.';
// agy prints this to stderr when it has no saved sign-in.
const NOT_SIGNED_IN = /authentication required|not signed in|log in/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LOOPBACK_MEMORY_URL = /^http:\/\/127\.0\.0\.1:\d+(?:\/mcp)?$/;
const AGY_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

// A call to the bot's own tools goes through call_mcp_tool. The loopback server reviews it when it runs.
function isOwnToolCall(name: string, args: unknown): boolean {
    const input = readRecord(args);

    return name === 'call_mcp_tool' && readString(input, 'ServerName', 'serverName', 'server_name', 'Server') === PROFILE_SERVER_NAME;
}

// The tool name and arguments inside a call_mcp_tool to the bot's own tools, so the hook review covers that call.
function readOwnToolCall(name: string, args: unknown): OwnToolCall | undefined {
    if (!isOwnToolCall(name, args)) {
        return undefined;
    }

    const input = readRecord(args);
    const toolName = readString(input, 'ToolName', 'toolName', 'tool_name', 'Tool');

    return toolName === undefined ? undefined : { name: toolName, input: input.Arguments ?? input.arguments ?? {} };
}

function isMemoryServerCall(name: string, args: unknown): boolean {
    const input = readRecord(args);

    return name === 'call_mcp_tool' && readString(input, 'ServerName', 'serverName', 'server_name', 'Server') === AI_MEMORY_SERVER_NAME;
}

// agy invokes external MCP servers via call_mcp_tool. Unwrap calls targeting the memory server to
// mcp__memory__<tool> so classifyToolCall skips only the five known tools and keeps all others reviewed.
function readMemoryToolCall(name: string, args: unknown): ToolCall | undefined {
    if (name !== 'call_mcp_tool') {
        return undefined;
    }

    return normalizeAiMemoryToolCall(name, args);
}

// Reads the local loopback memory server URL from the turn's MCP config. Helper turns omit it.
function readMemoryServerUrl(request: TurnRequest): string | undefined {
    const server = request.mcpServers?.[AI_MEMORY_SERVER_NAME];

    if (server === undefined || server.type !== 'http') {
        return undefined;
    }

    return LOOPBACK_MEMORY_URL.test(server.url) ? server.url : undefined;
}

// Reads the flag at call time. A check after an await is not narrowed to the value read before it.
function isAborted(signal: AbortSignal): boolean {
    return signal.aborted;
}

function outputText(value: unknown): string {
    if (typeof value === 'string') {
        return value;
    }

    return value === undefined ? '' : JSON.stringify(value);
}

// A short type text from a JSON schema, such as {kind: "interval"|"daily", everyMinutes?: number}.
function describeType(node: JsonSchemaNode): string {
    if (node.enum !== undefined) {
        return node.enum.map(value => JSON.stringify(value))
            .join('|');
    }

    if (node.const !== undefined) {
        return JSON.stringify(node.const);
    }

    const choices = node.anyOf ?? node.oneOf;

    if (choices !== undefined) {
        return choices.map(describeType)
            .join('|');
    }

    if (node.type === 'array') {
        return `${describeType(node.items ?? {})}[]`;
    }

    if (node.properties !== undefined) {
        const required = new Set(node.required ?? []);
        const fields = Object.entries(node.properties)
            .map(([name, field]) => `${name}${required.has(name) ? '' : '?'}: ${describeType(field)}`);

        return `{${fields.join(', ')}}`;
    }

    return Array.isArray(node.type) ? node.type.join('|') : node.type ?? 'any';
}

// agy calls MCP tools through call_mcp_tool without seeing their arguments, so it guessed wrong names and types. The prompt lists them.
function describeTools(tools: LoopbackTool[]): string {
    if (tools.length === 0) {
        return '';
    }

    const lines = tools.map((tool) => {
        const objectSchema = z.object(tool.inputSchema);
        const schema = z.toJSONSchema(objectSchema) as JsonSchemaNode;

        return `- ${tool.name} ${describeType(schema)}`;
    });

    return `Your CloudBot tools run through call_mcp_tool with ServerName ${PROFILE_SERVER_NAME}, the tool name as ToolName and an Arguments object. These are the tools and their arguments, where ? marks an optional one:\n${lines.join('\n')}\n\n`;
}

// Tell agy which ServerName to pass to call_mcp_tool when the memory server is attached to this turn.
function describeMemoryServer(hasMemoryServer: boolean): string {
    if (!hasMemoryServer) {
        return '';
    }

    return `Your memory server tools run through call_mcp_tool with ServerName ${AI_MEMORY_SERVER_NAME}, the tool name as ToolName and an Arguments object.\n\n`;
}

// Runs a turn on the Antigravity CLI (agy), which Google points Gemini subscriptions to. agy runs headless with
// stream-json, and a PreToolUse hook (docker/agy-hook.js) sends each tool call to the same review as a Claude call
// before it runs. The hook answer is the only way a call runs, since headless agy refuses calls it cannot ask about.
class AgyEngine implements AgentRunner {
    private readonly options: AgyEngineOptions;

    constructor(options: AgyEngineOptions) {
        this.options = options;
    }

    async loadCommands(): Promise<void> {
        await this.options.loadCommands?.();
    }

    async* runTurn(request: TurnRequest): AsyncGenerator<AgentEvent> {
        if (request.abortSignal.aborted) {
            return;
        }

        const requestedModel = request.model ?? undefined;
        const catalog = requestedModel === undefined ? undefined : await this.options.models?.read();
        const model = requestedModel === undefined || catalog === undefined ? undefined : toAgyModel(catalog, requestedModel, request.effort ?? undefined);

        // A stop during the read has no process to end yet, so the turn just does not start.
        if (isAborted(request.abortSignal)) {
            return;
        }

        if (catalog !== undefined && model === undefined) {
            yield { type: 'turn_error', message: `${this.options.label} no longer offers the model this bot selected. Choose another model in the header.`, isUsageLimit: false };

            return;
        }

        try {
            await prepareAgentWorkspace(request.workspaceDir);
        } catch {
            yield { type: 'turn_error', message: 'Could not prepare the agent workspace. Please try again.', isUsageLimit: false };

            return;
        }

        const memoryServerUrl = readMemoryServerUrl(request);
        const hasMemoryServer = memoryServerUrl !== undefined;
        const review = request.reviewToolCall ?? ((): Promise<ToolCallDecision> => Promise.resolve({ isAllowed: false, reason: REVIEW_FAILED_REASON }));
        const toolTurn = this.options.loopback.grantTurn({
            tools: request.tools ?? [],
            reviewToolCall: (call, signal) => this.reviewCall(call, review, signal, hasMemoryServer),
            disallowedTools: request.disallowedTools,
            offersPromptTool: false,
            reviewsEachCall: true,
            readOwnToolCall,
        });
        const sessionId = request.sessionId !== undefined && UUID.test(request.sessionId) ? request.sessionId : undefined;
        // A model slug holds its level, so the effort goes alone only when agy picks the model.
        const effort = model === undefined && request.effort !== undefined && request.effort !== null && AGY_EFFORTS.has(request.effort) ? request.effort : undefined;
        const extraEntries = Object.entries(request.extraEnvironment ?? {})
            .filter(([key]) => key !== AI_MEMORY_URL_ENV);
        const extraEnvironment = Object.fromEntries(extraEntries);
        const environment: Record<string, string> = {
            PATH: childPath(),
            ...extraEnvironment,
            CLOUDBOT_TOOLS_TOKEN: toolTurn.token,
            CLOUDBOT_AGY_REVIEW_URL: toolTurn.mcpUrl,
            CLOUDBOT_PERMISSION_MODE: request.permissionMode ?? 'ask',
            ...(memoryServerUrl === undefined ? {} : { [AI_MEMORY_URL_ENV]: memoryServerUrl }),
            ...(sessionId === undefined ? {} : { CLOUDBOT_AGY_CONVERSATION: sessionId }),
            ...(model === undefined ? {} : { CLOUDBOT_AGY_MODEL: model }),
            ...(effort === undefined ? {} : { CLOUDBOT_AGY_EFFORT: effort }),
            // agy runs a command anywhere in the text. So the wrapper turns commands off unless the owner sent one.
            ...(request.isCommand === true ? { CLOUDBOT_AGY_COMMANDS: '1' } : {}),
        };
        const child = this.options.launch.spawnFunction(this.options.command, this.options.args, {
            cwd: request.workspaceDir,
            env: environment,
            stdio: ['pipe', 'pipe', 'pipe'],
            shell: false,
            windowsHide: true,
            detached: true,
        });
        const stdout = child.stdout;

        if (stdout === null) {
            toolTurn.release();
            this.stop(child);
            yield { type: 'turn_error', message: `${this.options.label} could not start.`, isUsageLimit: false };

            return;
        }

        let errorText = '';
        const onAbort = (): void => {
            this.stop(child);
        };

        child.on('error', () => undefined);
        child.stdin?.on('error', () => undefined);
        child.stderr?.on('data', (chunk: Buffer) => {
            errorText = `${errorText}${chunk.toString('utf8')}`.slice(-4000);
        });
        request.abortSignal.addEventListener('abort', onAbort, { once: true });

        const instructions = request.systemPrompt === undefined ? '' : `${request.systemPrompt}\n\n`;
        const toolNote = describeTools(request.tools ?? []);
        const memoryNote = describeMemoryServer(hasMemoryServer);
        const message = { event: 'user', message: { content: [{ type: 'text', text: `${instructions}${toolNote}${memoryNote}${request.prompt}` }] } };

        child.stdin?.end(`${JSON.stringify(message)}\n`);

        // An object, so the check after the loop reads what the loop set.
        const progress = { isFinished: false };
        const textByStep = new Map<number, string>();

        try {
            const lines = createInterface({ input: stdout });

            // The lines are an async iterator, so `for await` is the only loop form that fits.
            for await (const line of lines) {
                const events = this.mapLine(line, textByStep);

                progress.isFinished = progress.isFinished || events.some(event => event.type === 'turn_finished' || event.type === 'turn_error');
                yield* events;
            }

            if (!progress.isFinished && !isAborted(request.abortSignal)) {
                const notSignedIn = NOT_SIGNED_IN.test(errorText);

                yield { type: 'turn_error', message: notSignedIn ? `${this.options.label} is not signed in. Ask me to connect ${this.options.label}.` : `${this.options.label} stopped before it answered.`, isUsageLimit: false };
            }
        } finally {
            request.abortSignal.removeEventListener('abort', onAbort);
            toolTurn.release();
            // Every path ends here, so the group is killed even after a clean end: an approved command may still run in it.
            this.stop(child);
        }
    }

    private stop(child: ChildProcess): void {
        this.options.launch.signalProcess(child, 'KILL');
    }

    private async reviewCall(
        call: ToolCall,
        review: NonNullable<TurnRequest['reviewToolCall']>,
        signal: AbortSignal,
        hasMemoryServer: boolean,
    ): Promise<ToolCallDecision> {
        // The bot's own tools come from the loopback server under their full MCP name.
        if (call.toolName.startsWith('mcp__')) {
            return review(call, signal);
        }

        if (REFUSED_TOOLS.has(call.toolName)) {
            return { isAllowed: false, reason: REFUSED_REASON };
        }

        if (isOwnToolCall(call.toolName, call.input)) {
            return { isAllowed: true };
        }

        const agyCall = toAgyCall(call.toolName, call.input);

        if (namesProtectedFolder(agyCall, this.options.protectedFolders)) {
            return { isAllowed: false, reason: AGY_PROTECTED_REASON };
        }

        if (isMemoryServerCall(call.toolName, call.input)) {
            if (!hasMemoryServer) {
                return { isAllowed: false, reason: MEMORY_UNAVAILABLE_REASON };
            }

            const memoryCall = readMemoryToolCall(call.toolName, call.input);

            if (memoryCall !== undefined) {
                return review(memoryCall, signal);
            }
        }

        const reviewed = toReviewedCall(agyCall);

        return review(reviewed, signal);
    }

    private mapLine(line: string, textByStep: Map<number, string>): AgentEvent[] {
        let parsed: AgyLine;

        try {
            parsed = JSON.parse(line) as AgyLine;
        } catch {
            return [];
        }

        if (parsed.event === 'init' && parsed.conversation_id !== undefined && UUID.test(parsed.conversation_id)) {
            return [{ type: 'session', sessionId: parsed.conversation_id }];
        }

        if (parsed.event === 'result') {
            const result = parsed.result ?? {};

            // agy keeps the last API error on the conversation and repeats it on later turns, so a turn that answered counts as finished.
            if (result.status === 'SUCCESS' || (result.response ?? '').trim() !== '') {
                return [{ type: 'turn_finished' }];
            }

            return [{ type: 'turn_error', message: result.error === undefined || result.error === '' ? `${this.options.label} could not finish the turn.` : `${this.options.label}: ${result.error}`, isUsageLimit: /quota|limit|exhausted/i.test(result.error ?? '') }];
        }

        const step = parsed.step_update;

        if (parsed.event !== 'step_update' || step === undefined) {
            return [];
        }

        if (step.step_type === 'agent_response') {
            // The chat shows the deltas live and saves only the full text, which is sent when the step is done.
            const stepIndex = step.step_index ?? 0;
            const delta = step.text_delta ?? '';
            const text = `${textByStep.get(stepIndex) ?? ''}${delta}`;
            const events: AgentEvent[] = delta === '' ? [] : [{ type: 'text_delta', text: delta }];

            if (step.state !== 'DONE') {
                textByStep.set(stepIndex, text);

                return events.length === 0 ? [{ type: 'activity' }] : events;
            }

            textByStep.delete(stepIndex);

            return text === '' ? [...events, { type: 'activity' }] : [...events, { type: 'text', text }];
        }

        if (step.step_type === 'tool') {
            const toolUseId = `agy-${String(step.step_index ?? 0)}`;
            const toolName = step.tool_info?.name ?? step.tool_name ?? 'tool';

            if (step.state === 'ACTIVE') {
                return [{ type: 'tool_started', toolUseId, toolName, input: step.tool_info?.parameters ?? {} }];
            }

            const isError = step.state === 'ERROR';

            return [{ type: 'tool_finished', toolUseId, isError, output: isError ? step.tool_info?.error?.message ?? 'The tool failed.' : outputText(step.tool_info?.output) }];
        }

        return [{ type: 'activity' }];
    }
}

export { AgyEngine, readMemoryToolCall, toAgyCall };
export type { AgyEngineOptions };
