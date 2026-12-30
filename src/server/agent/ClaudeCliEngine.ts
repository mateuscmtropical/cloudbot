import { execFile, spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

import type { PermissionMode } from '../../shared/permissionModes.ts';
import type { AgentEvent, TurnErrorEvent } from './AgentEvent.ts';
import type { AgentRunner, McpServerConfig, ToolCallDecision, TurnImage, TurnMessage, TurnRequest } from './AgentRunner.ts';
import { CliWork } from './CliWork.ts';
import { COMPACT_AT_TOKENS, effectiveContextWindow } from './compactionLimits.ts';
import { readSubagentDiskMeta } from './readSubagentMeta.ts';
import { validateAgentIsolation } from './buildClaudeCommand.ts';
import { buildCliDisallowedTools } from './buildCliDisallowedTools.ts';
import { buildAgentEnvironment, validateAgentUser } from './createAgentUserSpawn.ts';
import { APPROVE_TOOL_NAME } from './createLoopbackToolServer.ts';
import type { LoopbackToolServer, LoopbackTurn, LoopbackTurnGrant } from './createLoopbackToolServer.ts';
import { PROFILE_SERVER_NAME } from './createProfileToolServer.ts';
import { prepareAgentWorkspace } from './prepareAgentWorkspace.ts';
import { TURN_MARKER_VARIABLE, createTurnMarker, endTurnLeftovers } from './endTurnLeftovers.ts';
import { contextTokensOf, contextWindowOf, mapCliMessage, rememberResetsAt, withContextTokens, withResetsAt } from './mapCliMessage.ts';
import type { CliMessage } from './mapCliMessage.ts';
import { inheritedEnvironment } from '../childEnvironment.ts';
import { isClaudeModel } from '../models/modelChoices.ts';

type SpawnFunction = (command: string, args: string[], options: SpawnOptions) => ChildProcess;
type SignalAction = 'TERM' | 'KILL';

interface ClaudeCliEngineOptions {
    loopback: LoopbackToolServer;
    agentUser?: string | undefined;
    // The NODE_ENV of the server. In production an engine without an agent user is refused.
    nodeEnv?: string | undefined;
    pathToClaudeCodeExecutable?: string | undefined;
    environment?: Record<string, string> | undefined;
    // Tests inject a fake here. Production leaves it out and spawns the CLI.
    spawnFunction?: SpawnFunction | undefined;
    // Tests inject a fake here too. Production sends TERM, then KILL, to the process tree.
    signalProcess?: ((child: ChildProcess, action: SignalAction) => void) | undefined;
    // Tests inject a fake here too. Production ends the processes that still carry the turn's marker.
    endLeftovers?: ((marker: string, agentUser: string | undefined) => void) | undefined;
}

interface CliTurnFiles {
    mcpConfigPath: string;
    settingsPath: string;
    systemPromptPath?: string | undefined;
    agentsPath?: string | undefined;
}

interface CliExit {
    code: number | null;
    spawnError: Error | undefined;
}

const STDERR_TAIL_LENGTH = 4096;
// After the CLI exits, its output is read for this long, then the pipes are closed. A grandchild may hold them open.
const EXIT_GRACE_MS = 2000;
// A stop asks the CLI to end the turn first, and waits this long for its result and exit.
const INTERRUPT_GRACE_MS = 5000;
// Then the CLI gets TERM for this long before the tree is killed.
const TERM_GRACE_MS = 5000;
// After KILL, the exit is awaited this long at most, so a stop never hangs.
const KILL_WAIT_MS = 5000;
// A command or a subagent that blocks the main agent this long goes on in the background, so the agent is free again.
const BACKGROUND_AFTER_MS = 15_000;
// When the last background work ends, the CLI starts a reply about it. The input stays open this long for that reply to start.
const BACKGROUND_SETTLE_MS = 1000;
// Bounded wait for the CLI's control_response to mcp_set_servers so a hung attach never stalls a turn.
const MCP_ATTACH_TIMEOUT_MS = 10_000;
const NO_PROXY_VALUE = '127.0.0.1,localhost';
const APPROVE_TOOL_FULL_NAME = `mcp__${PROFILE_SERVER_NAME}__${APPROVE_TOOL_NAME}`;
// The CLI's own command. Sent as a user message, the CLI runs it as a command and answers with a result, as for a turn.
const COMPACT_COMMAND = '/compact';

// Images go in as base64 blocks of the same message as the text.
function buildContent(text: string, images: TurnImage[]): unknown {
    const imageBlocks = images.map(image => ({
        type: 'image',
        source: { type: 'base64', media_type: image.mediaType, data: image.data },
    }));

    if (imageBlocks.length === 0) {
        return text;
    }

    return text === '' ? imageBlocks : [{ type: 'text', text }, ...imageBlocks];
}

// The CLI reads one user message from stdin.
// With a uuid the CLI says when it reads the prompt.
function buildUserMessage(request: TurnRequest, uuid?: string): string {
    const content = buildContent(request.prompt, request.images ?? []);
    const message = { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, ...(uuid === undefined ? {} : { uuid }) };

    return `${JSON.stringify(message)}\n`;
}

// A message of the owner for the running turn. The CLI takes a user message that carries a uuid into the turn between tool rounds,
// or answers it as one more result when the turn has no step left.
function buildFollowUpMessage(followUp: TurnMessage, uuid: string): string {
    const content = buildContent(followUp.text, followUp.images ?? []);
    const message = { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, uuid };

    return `${JSON.stringify(message)}\n`;
}

// A success result that names queued sends is followed by another result, so the input stays open for it.
function hasQueuedSends(message: CliMessage): boolean {
    return message.type === 'result' && message.subtype === 'success' && (message.queued_turn_count ?? 0) > 0;
}

function buildControlMessage(requestId: string, request: Record<string, unknown>): string {
    const message = { type: 'control_request', request_id: requestId, request };

    return `${JSON.stringify(message)}\n`;
}

// The control request the engine sends for a stop. The CLI ends the turn with its background work and keeps the session.
// The messages it has not read are dropped there, since the chat keeps them for the next turn.
function buildInterruptMessage(requestId: string): string {
    return buildControlMessage(requestId, { subtype: 'interrupt', cancel_queued: true });
}

// The control request for a pause: the reply ends and the background work goes on. Checked with claude 2.1.356. A CLI that
// does not know the flag ends the background work too, as a stop does.
function buildPauseMessage(requestId: string): string {
    return buildControlMessage(requestId, { subtype: 'interrupt', spare_background_tasks: true });
}

// The control request that moves one command or subagent the main agent waits for to the background, like Ctrl+B in the terminal.
function buildBackgroundMessage(requestId: string, toolUseId: string): string {
    return buildControlMessage(requestId, { subtype: 'background_tasks', tool_use_id: toolUseId });
}

// The control request that adds or updates MCP servers on a live CLI process without restarting it or its background work.
function buildMcpSetServersMessage(requestId: string, servers: Record<string, McpServerConfig>): string {
    return buildControlMessage(requestId, { subtype: 'mcp_set_servers', servers });
}

// The control request that stops one running subagent or background task without ending the main turn or other tasks.
function buildStopTaskMessage(requestId: string, taskId: string): string {
    return buildControlMessage(requestId, { subtype: 'stop_task', task_id: taskId });
}

// The control request that changes the main turn's model on a live CLI process without touching running subagents.
function buildSetModelMessage(requestId: string, model: string): string {
    return buildControlMessage(requestId, { subtype: 'set_model', model });
}

// The control request that updates runtime flag settings (such as effortLevel) on a live CLI process without touching --settings.
function buildApplyFlagSettingsMessage(requestId: string, settings: Record<string, unknown>): string {
    return buildControlMessage(requestId, { subtype: 'apply_flag_settings', settings });
}

// A paused reply ends with an error result of the CLI. For the chat it is a reply that ended.
function withoutPauseError(agentEvent: AgentEvent): AgentEvent {
    return agentEvent.type === 'turn_error' && !agentEvent.isUsageLimit ? { type: 'turn_finished' } : agentEvent;
}

// A usage or turn limit holds for the background work too, so the turn ends at it.
function isLimitEvent(agentEvent: AgentEvent): boolean {
    return agentEvent.type === 'turn_limit' || (agentEvent.type === 'turn_error' && agentEvent.isUsageLimit);
}

// --tools is omitted so every built-in the installed CLI offers is available; settings.json forces every call through
// --permission-prompt-tool via its PreToolUse hook and ask rules.
// The prompt tool stays hidden from the model with --disallowedTools; the CLI still calls it as the permission tool.
// --setting-sources '' keeps the user, project and local settings out, so nothing bot-writable can add rules.
// The variadic --disallowedTools and --add-dir come last, so the next flag ends their values.
function buildCliArguments(request: TurnRequest, files: CliTurnFiles): string[] {
    const resumeArgs = request.sessionId ? ['--resume', request.sessionId] : [];
    const modelArgs = request.model === undefined || request.model === null || !isClaudeModel(request.model) ? [] : ['--model', request.model];
    const effortArgs = request.effort === undefined || request.effort === null ? [] : ['--effort', request.effort];
    const systemPromptArgs = files.systemPromptPath === undefined ? [] : ['--append-system-prompt-file', files.systemPromptPath];
    const agentArgs = files.agentsPath === undefined ? [] : ['--agents', files.agentsPath];
    const maxStepsArgs = request.maxSteps === undefined ? [] : ['--max-turns', String(request.maxSteps)];
    const maxSpendArgs = request.maxSpendUsd === undefined ? [] : ['--max-budget-usd', String(request.maxSpendUsd)];
    const disallowed = [APPROVE_TOOL_FULL_NAME, ...buildCliDisallowedTools(request.disallowedTools ?? [])];
    const directories = request.additionalDirectories ?? [];
    const directoryArgs = directories.length === 0 ? [] : ['--add-dir', ...directories];
    const permissionArgs = CLAUDE_PERMISSION_ARGS[request.permissionMode ?? 'ask'];

    return [
        '-p',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
        '--include-partial-messages',
        '--mcp-config',
        files.mcpConfigPath,
        '--strict-mcp-config',
        '--setting-sources',
        '',
        '--settings',
        files.settingsPath,
        '--permission-prompt-tool',
        APPROVE_TOOL_FULL_NAME,
        ...permissionArgs,
        ...resumeArgs,
        ...modelArgs,
        ...effortArgs,
        ...systemPromptArgs,
        ...agentArgs,
        ...maxStepsArgs,
        ...maxSpendArgs,
        '--disallowedTools',
        ...disallowed,
        ...directoryArgs,
    ];
}

// What the CLI still asks about reaches --permission-prompt-tool in every mode.
const CLAUDE_PERMISSION_ARGS: Record<PermissionMode, string[]> = {
    ask: [],
    auto: ['--permission-mode', 'auto'],
    yolo: ['--dangerously-skip-permissions'],
};

function parseCliLine(line: string): CliMessage | undefined {
    if (line.trim() === '') {
        return undefined;
    }

    try {
        // Each line is one stream-json message, typed as CliMessage.
        return JSON.parse(line) as CliMessage;
    } catch {
        return undefined;
    }
}

// Every tool_use the CLI prints is one the decision route may answer. The noting happens on the line event, as the line arrives.
function noteToolUses(line: string, turn: LoopbackTurn): void {
    const message = parseCliLine(line);

    if (message === undefined || message.type !== 'assistant') {
        return;
    }

    message.message.content.forEach((block) => {
        if (block.type === 'tool_use') {
            turn.noteToolUse(block.id, block.name, block.input);
        }
    });
}

// NO_PROXY and no_proxy get the loopback addresses, after any value the server already has.
function noProxyValues(inherited: Record<string, string | undefined>): Record<string, string> {
    const existing = [inherited.NO_PROXY, inherited.no_proxy].filter((value): value is string => value !== undefined && value !== '');
    const value = [...existing, NO_PROXY_VALUE].join(',');

    return { NO_PROXY: value, no_proxy: value };
}

// The environment of a CLI turn. The agent user gets only the variables sudo keeps, so the bot's own environment is never passed.
function buildEnvironment(options: ClaudeCliEngineOptions, extraEnvironment: Record<string, string>): Record<string, string> {
    if (options.agentUser) {
        return buildAgentEnvironment(options.agentUser, options.environment, extraEnvironment);
    }

    if (options.environment) {
        return { ...options.environment, ...extraEnvironment };
    }

    const liveEnvironment = inheritedEnvironment();
    const definedEntries = Object.entries(liveEnvironment)
        .filter((entry): entry is [string, string] => entry[1] !== undefined);
    const inherited = Object.fromEntries(definedEntries);

    return { ...inherited, ...extraEnvironment };
}

// The owner's remote servers go into the CLI config. The bot's own tools are served by the loopback endpoint.
function externalServers(request: TurnRequest): Record<string, unknown> | undefined {
    const servers = request.mcpServers ?? {};

    return Object.keys(servers).length === 0 ? undefined : servers;
}

function refuseUnreviewed(): Promise<ToolCallDecision> {
    return Promise.resolve({ isAllowed: false, reason: 'Tool calls are not reviewed for this turn, so the action was not run.' });
}

function buildGrant(request: TurnRequest): LoopbackTurnGrant {
    const reviewToolCall = request.reviewToolCall ?? refuseUnreviewed;
    const remoteServers = externalServers(request);

    return {
        tools: request.tools ?? [],
        reviewToolCall,
        remoteServers,
        extraAskServerNames: request.dynamicMcpServerNames,
        disallowedTools: request.disallowedTools,
        asksEachBuiltIn: (request.permissionMode ?? 'ask') === 'ask',
    };
}

// Reads the flag at call time. A check after an await is not narrowed to the value read before it.
function isAborted(signal: AbortSignal): boolean {
    return signal.aborted;
}

// Resolves true when the process exits within the time, false otherwise.
function exitsWithin(exited: Promise<CliExit>, milliseconds: number): Promise<boolean> {
    const timeout = new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
            resolve(false);
        }, milliseconds);

        timer.unref();
    });

    return Promise.race([exited.then(() => true), timeout]);
}

// The root-owned wrapper that signals one group of the agent user. It takes a positive group id and TERM or KILL, nothing else.
const SIGNAL_GROUP_PATH = '/usr/local/bin/cloudbot-signal-group';

// TERM and KILL for the CLI's process tree. Windows: taskkill /T ends the tree, and TERM ends only the CLI.
// POSIX: the CLI leads its own process group, so the signal goes to the group, descendants included, even after the leader exited.
// Agent user: the direct kill of the group is expected to fail with EPERM, since the group belongs to the agent user. The direct
// call still reaches the cloudbot-owned sudo leader. The sudo wrapper does the group work for TERM and KILL, see the sudoers file.
// The group id is the sudo pid, which is unverified on this PC.
function signalProcessTree(child: ChildProcess, action: SignalAction, agentUser: string | undefined): void {
    const pid = child.pid;

    if (pid === undefined) {
        return;
    }

    if (process.platform === 'win32') {
        if (action === 'TERM') {
            child.kill('SIGTERM');

            return;
        }

        execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => undefined);

        return;
    }

    const signal = action === 'TERM' ? 'SIGTERM' : 'SIGKILL';

    try {
        process.kill(-pid, signal);
    } catch {
        // The group is already gone. No fallback to the bare pid: after the leader exits, that pid may belong to another process.
    }

    if (agentUser !== undefined) {
        execFile('/usr/bin/sudo', ['-n', '-u', agentUser, '--', SIGNAL_GROUP_PATH, String(pid), action], () => undefined);
    }
}

class ClaudeCliEngine implements AgentRunner {
    private readonly options: ClaudeCliEngineOptions;
    private readonly spawnFunction: SpawnFunction;
    // Stops for the CLI processes that are running now. close() calls them when the server shuts down.
    private readonly stops = new Set<() => Promise<void>>();

    constructor(options: ClaudeCliEngineOptions) {
        const agentUser = options.agentUser;
        const pathToClaudeCodeExecutable = options.pathToClaudeCodeExecutable;

        validateAgentIsolation(agentUser, options.nodeEnv);
        if (agentUser) {
            validateAgentUser(agentUser);
            if (!(pathToClaudeCodeExecutable ?? '').startsWith('/')) {
                throw new Error('The agent CLI path must be absolute.');
            }
        }

        // A .cmd shim is a batch file, so a stop would signal cmd.exe and not the CLI.
        if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(pathToClaudeCodeExecutable ?? '')) {
            throw new Error('Point the CLI path at claude.exe, not at the .cmd or .bat shim.');
        }

        this.options = { ...options, agentUser, pathToClaudeCodeExecutable };
        this.spawnFunction = options.spawnFunction ?? spawn;
    }

    async* runTurn(request: TurnRequest): AsyncGenerator<AgentEvent> {
        // An abort event that already fired is never seen again, so check the state first.
        if (request.abortSignal.aborted) {
            return;
        }

        if (this.options.agentUser) {
            try {
                await prepareAgentWorkspace(request.workspaceDir);
            } catch (error: unknown) {
                console.error('Could not prepare the agent workspace:', error);
                yield { type: 'turn_error', message: 'Could not prepare the agent workspace. Please try again.', isUsageLimit: false };

                return;
            }
        }

        // The abort may have come during the preparation, which has no listener yet.
        if (isAborted(request.abortSignal)) {
            return;
        }

        const grant = buildGrant(request);
        const turn = this.options.loopback.grantTurn(grant);

        try {
            yield* this.runProcess(request, turn);
        } finally {
            turn.release();
        }
    }

    // Runs /compact in the session of the request, with the same arguments as a turn.
    async compactSession(request: TurnRequest): Promise<void> {
        for await (const event of this.runTurn({ ...request, prompt: COMPACT_COMMAND })) {
            if (event.type === 'turn_error') {
                throw new Error(event.message);
            }
        }
    }

    // Stops the CLI processes that run now, for the server shutdown. Each stop is bounded, so this never hangs.
    async close(): Promise<void> {
        const stops = [...this.stops];

        const pending = stops.map(stop => stop());

        await Promise.all(pending);
    }

    private async* runProcess(request: TurnRequest, turn: LoopbackTurn): AsyncGenerator<AgentEvent> {
        // The system prompt already holds the framed memory. --setting-sources '' keeps the CLI from loading any file of its own.
        const systemPromptText = request.systemPrompt ?? '';
        const systemPromptPath = systemPromptText === '' ? undefined : turn.writeFile('system-prompt.txt', systemPromptText);
        const agentsText = request.agents === undefined ? undefined : JSON.stringify(request.agents);
        const agentsPath = agentsText === undefined ? undefined : turn.writeFile('agents.json', agentsText);
        const args = buildCliArguments(request, { mcpConfigPath: turn.mcpConfigPath, settingsPath: turn.settingsPath, systemPromptPath, agentsPath });
        const inherited = this.options.environment ?? inheritedEnvironment();
        // The review variables and marker come after request.extraEnvironment so the request cannot replace them,
        // and pass through extraEnvironment so buildAgentEnvironment keeps them for the agent user.
        const turnMarker = createTurnMarker();
        const extraEnvironment = { ...noProxyValues(inherited), ...request.extraEnvironment, ...turn.agyReviewEnvironment, [TURN_MARKER_VARIABLE]: turnMarker };
        const environment = buildEnvironment(this.options, extraEnvironment);
        const command = this.commandFor(args);
        const child = this.spawnFunction(command.file, command.args, {
            cwd: request.workspaceDir,
            env: environment,
            stdio: ['pipe', 'pipe', 'pipe'],
            shell: false,
            windowsHide: true,
            // On POSIX the CLI leads its own process group, so a stop can signal its tools too.
            detached: process.platform !== 'win32',
        });
        const stdout = child.stdout;

        if (stdout === null) {
            throw new Error('The Claude CLI was started without an output pipe.');
        }

        let stderrTail = '';

        child.stderr?.on('data', (chunk: Buffer) => {
            stderrTail = (stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_LENGTH);
        });
        // A second error on the child is never uncaught, and a stdin write after an early exit is not an error either.
        child.on('error', () => undefined);
        child.stdin?.on('error', () => undefined);

        let exitResult: CliExit | undefined;
        const exited = new Promise<CliExit>((resolve) => {
            child.once('exit', (code: number | null) => {
                exitResult = { code, spawnError: undefined };
                resolve(exitResult);
            });
            child.once('error', (error: Error) => {
                exitResult = { code: null, spawnError: error };
                resolve(exitResult);
            });
        });

        const lines = createInterface({ input: stdout, crlfDelay: Infinity });
        const closeStreams = (): void => {
            stdout.destroy();
            child.stderr?.destroy();
            lines.close();
        };

        // A spawn failure never ends stdout, and a child that exited leaves its pipes open only if a grandchild holds them.
        void exited.then((result) => {
            if (result.spawnError !== undefined) {
                lines.close();

                return;
            }

            setTimeout(closeStreams, EXIT_GRACE_MS)
                .unref();
        });

        // Stdin stays open while the turn runs, so a stop can send the interrupt and the owner can add a message.
        // It closes after the last result, and the CLI exits then.
        const claudeConfigDir = environment.CLAUDE_CONFIG_DIR;
        const promptId = randomUUID();
        let inputEnded = false;
        let activeSessionId: string | undefined = request.sessionId;
        const work = new CliWork(promptId, request.agents, {
            initialModel: request.model ?? undefined,
            initialEffort: request.effort ?? null,
            readSubagentMeta: taskId => readSubagentDiskMeta(claudeConfigDir, request.workspaceDir, activeSessionId, taskId),
        });
        // One timer per command that blocks the main agent, by its tool use.
        const blockTimers = new Map<string, NodeJS.Timeout>();
        const movedToolUses = new Set<string>();
        let settleTimer: NodeJS.Timeout | undefined;
        const dynamicMcpServers = new Map<string, McpServerConfig>();
        const pendingMcpRequests = new Map<string, { serverName: string; resolve: (attached: boolean) => void; timer: NodeJS.Timeout }>();
        const pendingModelRequests = new Map<string, { requested: string; resolve: (model: string | undefined) => void; timer: NodeJS.Timeout }>();
        const pendingEffortRequests = new Map<string, { requested: string; resolve: (applied: boolean) => void; timer: NodeJS.Timeout }>();
        let currentEffort: string | null = request.effort ?? null;
        const settlePendingMcp = (requestId: string, attached: boolean): void => {
            const pending = pendingMcpRequests.get(requestId);

            if (pending === undefined) {
                return;
            }

            clearTimeout(pending.timer);
            pendingMcpRequests.delete(requestId);

            if (!attached) {
                dynamicMcpServers.delete(pending.serverName);
            }

            pending.resolve(attached);
        };
        const settlePendingModel = (requestId: string, model: string | undefined): void => {
            const pending = pendingModelRequests.get(requestId);

            if (pending === undefined) {
                return;
            }

            clearTimeout(pending.timer);
            pendingModelRequests.delete(requestId);
            pending.resolve(model);
        };
        const settlePendingEffort = (requestId: string, applied: boolean): void => {
            const pending = pendingEffortRequests.get(requestId);

            if (pending === undefined) {
                return;
            }

            clearTimeout(pending.timer);
            pendingEffortRequests.delete(requestId);

            if (applied) {
                currentEffort = pending.requested;
                work.setMainEffort(pending.requested);
            }

            pending.resolve(applied);
        };
        const endInput = (): void => {
            clearTimeout(settleTimer);
            [...pendingMcpRequests.keys()].forEach((requestId) => {
                settlePendingMcp(requestId, false);
            });
            [...pendingModelRequests.keys()].forEach((requestId) => {
                settlePendingModel(requestId, undefined);
            });
            [...pendingEffortRequests.keys()].forEach((requestId) => {
                settlePendingEffort(requestId, false);
            });

            if (request.inbox !== undefined) {
                request.inbox.deliver = undefined;
                request.inbox.pauseReply = undefined;
                request.inbox.attachMcpServer = undefined;
                request.inbox.stopTask = undefined;
                request.inbox.setModel = undefined;
                request.inbox.setEffort = undefined;
            }

            if (!inputEnded) {
                inputEnded = true;
                child.stdin?.end();
            }
        };

        const signalChild = this.options.signalProcess ?? ((target: ChildProcess, action: SignalAction) => {
            signalProcessTree(target, action, this.options.agentUser);
        });
        let stopping: Promise<void> | undefined;
        const runStop = async (): Promise<void> => {
            if (exitResult === undefined) {
                const requestId = `stop-${randomUUID()}`;
                const interrupt = buildInterruptMessage(requestId);

                child.stdin?.write(interrupt);

                // No result comes when no reply is being written, so the input ends here and the CLI exits.
                if (!work.isReplying) {
                    endInput();
                }

                if (!(await exitsWithin(exited, INTERRUPT_GRACE_MS))) {
                    // Windows skips TERM: it would end the CLI alone, and taskkill /T could then no longer reach its tools.
                    let exitedAfterTerm = false;

                    if (process.platform !== 'win32') {
                        signalChild(child, 'TERM');
                        exitedAfterTerm = await exitsWithin(exited, TERM_GRACE_MS);
                    }

                    if (!exitedAfterTerm) {
                        signalChild(child, 'KILL');
                        await exitsWithin(exited, KILL_WAIT_MS);
                    }
                }
            }

            // The group can outlive its leader, so POSIX cleans it up even after a clean exit. On Windows an exited pid may be
            // reused, so nothing is sent once the CLI has exited.
            if (exitResult === undefined || process.platform !== 'win32') {
                signalChild(child, 'KILL');
            }
            endInput();
            closeStreams();
        };
        const stopChild = (): Promise<void> => {
            if (stopping === undefined) {
                stopping = runStop();
            }

            return stopping;
        };

        const stop = { isStopped: false };
        const onAbort = (): void => {
            stop.isStopped = true;
            void stopChild();
        };

        this.stops.add(stopChild);
        request.abortSignal.addEventListener('abort', onAbort, { once: true });
        // An abort that came before the listener existed is caught here, so no CLI runs past it.
        if (request.abortSignal.aborted) {
            onAbort();
        }

        const userMessage = buildUserMessage(request, promptId);

        child.stdin?.write(userMessage);

        const stdin = child.stdin;
        // A stop, an exit or the end of the input all refuse the message, so the chat queues it.
        const canWrite = (): boolean => !inputEnded && !stop.isStopped && exitResult === undefined;
        const moveToBackground = (toolUseId: string): void => {
            if (canWrite() && !movedToolUses.has(toolUseId)) {
                movedToolUses.add(toolUseId);

                const requestId = `background-${randomUUID()}`;
                const backgroundMessage = buildBackgroundMessage(requestId, toolUseId);

                stdin?.write(backgroundMessage);
            }
        };
        // Only a turn the owner can talk to moves its work to the background. There the reply comes later, when the work ends.
        const releaseMainAgent = (): void => {
            const blockingIds = request.inbox === undefined ? [] : work.blockingToolUseIds;

            [...blockTimers.entries()]
                .filter(([toolUseId]) => !blockingIds.includes(toolUseId))
                .forEach(([toolUseId, timer]) => {
                    clearTimeout(timer);
                    blockTimers.delete(toolUseId);
                });
            blockingIds.forEach((toolUseId) => {
                // A message waits for this command, so it does not get its time.
                if (work.hasUnread) {
                    moveToBackground(toolUseId);

                    return;
                }

                if (!blockTimers.has(toolUseId)) {
                    const timer = setTimeout(() => {
                        moveToBackground(toolUseId);
                    }, BACKGROUND_AFTER_MS);

                    timer.unref();
                    blockTimers.set(toolUseId, timer);
                }
            });
        };
        const deliver = (message: TurnMessage): boolean => {
            const isTooEarly = message.startsReply === true && (work.isReplying || work.hasUnread);

            if (stdin === null || !canWrite() || isTooEarly) {
                return false;
            }

            const uuid = randomUUID();
            const followUp = buildFollowUpMessage(message, uuid);

            work.addMessage(uuid, () => {
                turn.forgetRefusals();
                message.onRead?.();
            });
            stdin.write(followUp);
            releaseMainAgent();

            return true;
        };
        const attachMcpServer = (name: string, config: McpServerConfig): Promise<boolean> => {
            if (stdin === null || !canWrite()) {
                return Promise.resolve(false);
            }

            dynamicMcpServers.set(name, config);

            const requestId = `mcp-${randomUUID()}`;
            const servers = Object.fromEntries(dynamicMcpServers);
            const mcpMessage = buildMcpSetServersMessage(requestId, servers);

            return new Promise<boolean>((resolve) => {
                const timer = setTimeout(() => {
                    settlePendingMcp(requestId, false);
                }, MCP_ATTACH_TIMEOUT_MS);

                timer.unref();
                pendingMcpRequests.set(requestId, { serverName: name, resolve, timer });
                stdin.write(mcpMessage);
            });
        };
        const stopTask = (taskId: string): boolean => {
            if (stdin === null || !canWrite() || !work.hasTask(taskId)) {
                return false;
            }

            const requestId = `stop-task-${randomUUID()}`;
            const stopTaskMessage = buildStopTaskMessage(requestId, taskId);

            stdin.write(stopTaskMessage);

            return true;
        };
        const setModel = (model: string | null): Promise<string | undefined> => {
            if (stdin === null || !canWrite()) {
                return Promise.resolve(undefined);
            }

            if (model !== null && !isClaudeModel(model)) {
                return Promise.resolve(undefined);
            }

            const target = model ?? 'default';
            const requestId = `model-${randomUUID()}`;
            const modelMessage = buildSetModelMessage(requestId, target);

            return new Promise<string | undefined>((resolve) => {
                const timer = setTimeout(() => {
                    settlePendingModel(requestId, undefined);
                }, MCP_ATTACH_TIMEOUT_MS);

                timer.unref();
                pendingModelRequests.set(requestId, { requested: target, resolve, timer });
                stdin.write(modelMessage);
            });
        };
        const setEffort = (effort: string | null): Promise<boolean> => {
            if (stdin === null || !canWrite()) {
                return Promise.resolve(false);
            }

            // Clearing an already-set effort back to provider default cannot be done live via apply_flag_settings.
            if (effort === null) {
                return Promise.resolve(currentEffort === null);
            }

            const requestId = `effort-${randomUUID()}`;
            const effortMessage = buildApplyFlagSettingsMessage(requestId, { effortLevel: effort });

            return new Promise<boolean>((resolve) => {
                const timer = setTimeout(() => {
                    settlePendingEffort(requestId, false);
                }, MCP_ATTACH_TIMEOUT_MS);

                timer.unref();
                pendingEffortRequests.set(requestId, { requested: effort, resolve, timer });
                stdin.write(effortMessage);
            });
        };
        const pause = { isPending: false };
        const pauseReply = (): boolean => {
            if (!canWrite() || !work.isReplying || !work.hasBackgroundWork) {
                return false;
            }

            const requestId = `pause-${randomUUID()}`;
            const pauseMessage = buildPauseMessage(requestId);

            pause.isPending = true;
            stdin?.write(pauseMessage);
            // A card for a call of the paused reply closes. The cards of the background work stay.
            work.openToolUseIds.forEach((toolUseId) => {
                turn.withdrawCall(toolUseId);
            });

            return true;
        };
        // Closes the input once nothing more can come. The CLI answers what it already read before it exits. Once its input is
        // closed, the CLI stops the subagents that still run 10 minutes after the last reply, so the input stays open for any
        // turn with background work, also for one that takes no message.
        const settleInput = (): void => {
            clearTimeout(settleTimer);

            if (inputEnded || work.isReplying || work.hasUnread) {
                return;
            }

            if (!work.hasUsedBackground) {
                endInput();

                return;
            }

            if (!work.hasBackgroundWork) {
                settleTimer = setTimeout(() => {
                    if (!work.isReplying && !work.hasUnread && !work.hasBackgroundWork) {
                        endInput();
                    }
                }, BACKGROUND_SETTLE_MS);
            }
        };
        let reportedWork = JSON.stringify([[], [], [], true]);
        const workEvents = (): AgentEvent[] => {
            // The start and the end of a reply without background work are known from the turn itself.
            const isReplying = !work.hasUsedBackground || work.isReplying;
            const { tasks, taskItems, subagents } = work;
            const currentWork = JSON.stringify([tasks, taskItems, subagents, isReplying]);

            if (currentWork === reportedWork) {
                return [];
            }

            reportedWork = currentWork;

            return [{ type: 'background_work', tasks, ...(taskItems.length === 0 ? {} : { taskItems }), subagents, isReplying }];
        };
        // The inbox opens once the session started. A message given to a CLI that failed before that could be lost on the retry.
        const openInbox = (): void => {
            if (request.inbox !== undefined && canWrite() && request.inbox.deliver === undefined) {
                request.inbox.deliver = deliver;
                request.inbox.takesCommands = true;
                request.inbox.pauseReply = pauseReply;
                request.inbox.attachMcpServer = attachMcpServer;
                request.inbox.stopTask = stopTask;
                request.inbox.setModel = setModel;
                request.inbox.setEffort = setEffort;
                request.inbox.onOpen?.();
            }
        };

        let latestResetsAt: number | undefined;
        let latestModel: string | undefined;
        let latestContextTokens: number | undefined;
        let latestContextWindow: number | undefined;
        let sawResult = false;

        lines.on('line', (line: string) => {
            noteToolUses(line, turn);
        });

        try {
            // The line reader is an async iterator, so `for await` is the only loop form that fits. Plain loops are banned by lint.
            for await (const line of lines) {
                const message = parseCliLine(line);

                if (message !== undefined) {
                    if (message.type === 'control_response') {
                        const response = message.response;
                        const pendingMcp = pendingMcpRequests.get(response.request_id);

                        if (pendingMcp !== undefined) {
                            const serverErrors = response.response?.errors;
                            const hasServerError = serverErrors !== undefined && Object.prototype.hasOwnProperty.call(serverErrors, pendingMcp.serverName);
                            const isAttached = response.subtype === 'success' && !hasServerError;

                            settlePendingMcp(response.request_id, isAttached);
                        }

                        const pendingModel = pendingModelRequests.get(response.request_id);

                        if (pendingModel !== undefined) {
                            if (response.subtype === 'success') {
                                const appliedModel = response.response?.model ?? pendingModel.requested;

                                latestModel = appliedModel;
                                work.setMainModel(response.response?.model ?? (pendingModel.requested === 'default' ? null : pendingModel.requested));
                                settlePendingModel(response.request_id, appliedModel);
                            } else {
                                settlePendingModel(response.request_id, undefined);
                            }
                        }

                        const pendingEffort = pendingEffortRequests.get(response.request_id);

                        if (pendingEffort !== undefined) {
                            settlePendingEffort(response.request_id, response.subtype === 'success');
                        }
                    }

                    work.read(message);
                    releaseMainAgent();
                }

                if (message !== undefined && work.isBeforePrompt(message) && !stop.isStopped) {
                    yield { type: 'activity' };

                    continue;
                }

                if (message?.type === 'system' && message.subtype === 'init') {
                    if (message.session_id !== undefined) {
                        activeSessionId = message.session_id;
                    }

                    if (message.model !== undefined) {
                        latestModel = message.model;
                    }

                    clearTimeout(settleTimer);
                    openInbox();
                }

                // The last result ends the input, and any result does during a stop, so the CLI exits at once and does not wait for
                // the grace period. The input stays open while the CLI holds a message it has not read, and while work goes on in
                // the background. Closing it then would leave the owner's messages waiting until all of that work ends.
                if (message?.type === 'result') {
                    sawResult = true;

                    if (stop.isStopped) {
                        endInput();
                    } else if (!hasQueuedSends(message)) {
                        settleInput();
                    }
                }

                if (message?.type === 'system' && message.subtype === 'background_tasks_changed' && sawResult) {
                    settleInput();
                }

                // While stopping, the lines are still read, so the result arrives and closes stdin. Their events are dropped.
                if (stop.isStopped || message === undefined) {
                    continue;
                }

                if (
                    message.type === 'assistant'
                    && message.error === undefined
                    && (message.parent_tool_use_id === null || message.parent_tool_use_id === undefined)
                    && message.message.model !== undefined
                    && !message.message.model.startsWith('<')
                    && message.message.model !== latestModel
                ) {
                    latestModel = message.message.model;
                    yield { type: 'runtime', model: latestModel };
                }

                if (message.type === 'system' && message.subtype === 'compact_boundary') {
                    latestContextTokens = undefined;
                }

                const usedTokens = contextTokensOf(message);

                if (usedTokens !== undefined) {
                    latestContextTokens = usedTokens;
                }

                const reportedWindow = contextWindowOf(message, latestModel);

                if (reportedWindow !== undefined) {
                    latestContextWindow = effectiveContextWindow(reportedWindow, COMPACT_AT_TOKENS);
                }

                const isPausedResult = message.type === 'result' && pause.isPending;
                const cliEvents = mapCliMessage(message);
                const mappedEvents = isPausedResult ? cliEvents.map(withoutPauseError) : cliEvents;

                if (isPausedResult) {
                    pause.isPending = false;
                }

                if (mappedEvents.some(isLimitEvent)) {
                    endInput();
                }

                // A message that maps to no event still shows the turn is alive, such as tool progress or a retry.
                const agentEvents: AgentEvent[] = mappedEvents.length === 0 ? [{ type: 'activity' }] : mappedEvents;

                agentEvents.forEach((agentEvent) => {
                    latestResetsAt = rememberResetsAt(agentEvent, latestResetsAt);
                });

                const turnEvents = agentEvents.map((agentEvent) => {
                    const resetEvent = withResetsAt(agentEvent, latestResetsAt);

                    return withContextTokens(resetEvent, latestContextTokens, latestContextWindow);
                });

                yield* turnEvents;
                yield* workEvents();
            }
        } finally {
            clearTimeout(settleTimer);
            blockTimers.forEach((timer) => {
                clearTimeout(timer);
            });
            lines.close();
            request.abortSignal.removeEventListener('abort', onAbort);
            // Every path ends here, so the group is killed even after a clean exit: an approved command may still run in it.
            await stopChild();
            this.stops.delete(stopChild);
            // A command that started its own session is outside the group, so it is found by the turn's marker (#165).
            (this.options.endLeftovers ?? endTurnLeftovers)(turnMarker, this.options.agentUser);
        }

        const result = await exited;

        // The owner stopped the turn, so the exit is not an error.
        if (stop.isStopped) {
            return;
        }

        const failure = this.failureEvent(result, sawResult, stderrTail);

        if (failure !== undefined) {
            yield withResetsAt(failure, latestResetsAt);
        }
    }

    // A turn ends with a result message. An exit without one is an error, whatever the exit code.
    private failureEvent(exitResult: CliExit, sawResult: boolean, stderrText: string): TurnErrorEvent | undefined {
        if (exitResult.spawnError !== undefined) {
            console.error('Could not start the Claude CLI:', exitResult.spawnError.message);

            return { type: 'turn_error', message: 'Could not start the Claude CLI. Check the server setup.', isUsageLimit: false };
        }

        // A result message already reported the outcome of the turn, including its failures.
        if (sawResult) {
            return undefined;
        }

        if (stderrText) {
            // Keep untrusted CLI text on one quoted line in error reports.
            const report = JSON.stringify({ stderrTail: stderrText, exitCode: exitResult.code });

            console.error('Agent process diagnostics:', report);
        }

        return { type: 'turn_error', message: 'The Claude CLI stopped before the turn ended.', isUsageLimit: false };
    }

    // The sudoers line allows only the native CLI path for the agent user, so the executable is never a shell command.
    private commandFor(args: string[]): { file: string; args: string[] } {
        const executable = this.options.pathToClaudeCodeExecutable ?? 'claude';

        if (this.options.agentUser) {
            return { file: '/usr/bin/sudo', args: ['-n', '-u', this.options.agentUser, '--', executable, ...args] };
        }

        return { file: executable, args };
    }
}

export { BACKGROUND_AFTER_MS, BACKGROUND_SETTLE_MS, ClaudeCliEngine, buildCliArguments, buildFollowUpMessage, buildInterruptMessage, buildUserMessage, noProxyValues, signalProcessTree };
export type { ClaudeCliEngineOptions, CliTurnFiles, SignalAction, SpawnFunction };
