import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline';

import type { ProxyCallGate, ProxyCallReview } from '../apps/AppProxy.ts';
import type { AgentEvent } from './AgentEvent.ts';
import type { AgentRunner, McpServerConfig, TurnImage, TurnMessage, TurnRequest } from './AgentRunner.ts';
import { answerCodexRequest } from './answerCodexRequest.ts';
import type { CodexAnswer } from './answerCodexRequest.ts';
import { signalProcessTree } from './ClaudeCliEngine.ts';
import type { SignalAction, SpawnFunction } from './ClaudeCliEngine.ts';
import { CODEX_LOCKED_CONFIG, CODEX_THREAD_MODES, CODEX_TOOL_TOKEN_VARIABLE, isFileChangeItem, isMcpToolCallItem } from './codexProtocol.ts';
import type { CodexFileChange, CodexMessage, CodexRequestId, CodexThreadItem, CodexTurn } from './codexProtocol.ts';
import { COMPACT_AT_TOKENS, effectiveContextWindow } from './compactionLimits.ts';
import type { LoopbackToolServer, LoopbackTurn } from './createLoopbackToolServer.ts';
import { PROFILE_SERVER_NAME } from './createProfileToolServer.ts';
import { AI_MEMORY_SERVER_NAME } from '../../shared/aiMemory.ts';
import { mapCodexNotification, mapCodexTurnEnd, readContextTokens, readContextWindow, readItem } from './mapCodexNotification.ts';
import { prepareAgentWorkspace } from './prepareAgentWorkspace.ts';
import { codexAgentLaunch } from './codexAgentLaunch.ts';
import { writeCodexTurnImages } from './writeCodexTurnImages.ts';
import type { CodexTurnImages } from './writeCodexTurnImages.ts';
import { childPath } from '../childEnvironment.ts';
import type { ProviderModelCatalog, ProviderModelCatalogs } from '../providers/ProviderModelCatalogs.ts';
import { readCliCommands, readCommandName } from '../providers/cliCommands.ts';
import { readCodexModelCatalog } from './readCodexModelCatalog.ts';

interface CodexEngineOptions {
    // The absolute path of the codex binary.
    codexPath: string;
    // The CODEX_HOME of a bot. CloudBot owns the folder, and the Codex sign-in and config of the bot live in it.
    codexHomeFor: (botId: string) => string;
    // The environment of the app server. Unset gives PATH only, so no variable of the CloudBot server reaches Codex.
    environment?: Record<string, string> | undefined;
    // More -c overrides, added after the locked ones. Tests point Codex at a fake model server with them.
    extraConfig?: string[] | undefined;
    // Serves the bot's own tools. Unset means a Codex turn has no CloudBot tools.
    loopback?: LoopbackToolServer | undefined;
    // Opens a gated address of a connected server for one turn, the app proxy in production. Unset means a Codex turn
    // gets no connected servers, since a call to the plain address would not be checked again at the proxy.
    callGates?: { openCallGate: (address: string, reviewCall?: ProxyCallReview) => ProxyCallGate | undefined } | undefined;
    // Server-internal AppProxy route for the local ai-memory server so Codex Auto and YOLO turns also review every memory call.
    memoryGateAddress?: string | undefined;
    // How long a review may take before the call is declined. The approval gate waits one hour, so this outlasts it.
    reviewTimeoutMs?: number | undefined;
    // Runs Codex as this user through docker/cloudbot-codex, which keeps CODEX_HOME in that user's home. codexHomeFor is then unused.
    agentUser?: string | undefined;
    // Where a turn writes the attached images when Codex runs as the agent user. The agent user's group must read it.
    imageRoot?: string | undefined;
    // An API key Codex signs in with before each turn. CloudBot passes a placeholder here, and openai_base_url in
    // extraConfig points Codex at the key proxy, which adds the real key. The app server ignores CODEX_API_KEY.
    apiKeyLogin?: string | undefined;
    modelCatalogs?: ProviderModelCatalogs | undefined;
    // Tests inject fakes here. Production spawns the binary and signals its process group.
    spawnFunction?: SpawnFunction | undefined;
    signalProcess?: ((child: ChildProcess, action: SignalAction) => void) | undefined;
}

// The files with the images of the prompt, and what writes the images of a later message.
interface ProcessImages {
    imagePaths: string[];
    writeImages: (images: TurnImage[]) => string[];
}

interface PendingCall {
    resolve: (message: CodexMessage) => void;
}

// A turn sends the prompt. A compaction only asks Codex to compact the thread the turn left. A read of the commands opens no thread.
type SessionAction = 'turn' | 'compact' | 'commands';

interface TurnProgress {
    threadId: string | undefined;
    turnId: string | undefined;
    isSessionReported: boolean;
    isTurnOver: boolean;
    toolCount: number;
    // Commands and file changes asked for. A command asks before its item starts, so the step limit counts the asks.
    approvalCount: number;
    setupError: string | undefined;
    // The input tokens of the last model call so far.
    contextTokens: number | undefined;
    contextWindow: number | undefined;
    isCompaction: boolean;
}

const DEFAULT_REVIEW_TIMEOUT_MS = 65 * 60 * 1000;
// A stop asks Codex to interrupt the turn first and waits this long. In the spike the turn ended in about 3.5 seconds.
const INTERRUPT_GRACE_MS = 8000;
// After the turn, the app server gets this long to exit once its input closes.
const EXIT_GRACE_MS = 2000;
const TERM_GRACE_MS = 5000;
const KILL_WAIT_MS = 5000;
const PRIVATE_FOLDER_MODE = 0o700;
const CODEX_USER_HOME_SUFFIX = '-home';
const CLIENT_NAME = 'cloudbot';
const CLIENT_VERSION = '0.0.0';
const START_FAILED = 'Codex could not start the turn.';
const UPDATED_INSTRUCTIONS = 'Your instructions changed. These replace all earlier developer instructions.\n\n';
const STOPPED_EARLY = 'Codex stopped before the turn ended.';
// The setup calls answer at once when Codex works. A Codex that never answers would hold the turn open.
const SETUP_TIMEOUT_MS = 60000;
const SETUP_TIMED_OUT = 'Codex did not answer.';
const APPROVAL_METHODS = ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'mcpServer/elicitation/request'];
// Codex reads the loopback token from this variable, so the token is never on the command line. The locked config keeps
// it out of the commands Codex runs.
const TOOL_TOKEN_VARIABLE = CODEX_TOOL_TOKEN_VARIABLE;
// The names ConnectedApps accepts. Anything else is left out, since it would become part of a config key.
const REMOTE_SERVER_NAME_PATTERN = /^[a-z][a-z0-9-]{1,30}$/;
// A bot tool may wait for the owner, such as a secret form, so Codex waits as long as an approval may.
const TOOL_TIMEOUT_SECONDS = 3900;

function buildCodexArguments(extraConfig: string[]): string[] {
    const overrides = [...CODEX_LOCKED_CONFIG, ...extraConfig].flatMap(setting => ['-c', setting]);

    return ['app-server', ...overrides];
}

function parseLine(line: string): CodexMessage | undefined {
    try {
        const parsed: unknown = JSON.parse(line);

        return parsed !== null && typeof parsed === 'object' ? parsed : undefined;
    } catch {
        return undefined;
    }
}

async function readAllModelCatalog(call: (method: string, params: Record<string, unknown>) => Promise<CodexMessage>, cursor?: string, models: unknown[] = [], seenCursors: Set<string> = new Set()): Promise<ProviderModelCatalog | undefined> {
    if (cursor !== undefined && (seenCursors.has(cursor) || seenCursors.size >= 100)) {
        return readCodexModelCatalog(models);
    }

    if (cursor !== undefined) {
        seenCursors.add(cursor);
    }

    const params = { includeHidden: false, limit: 100, ...(cursor === undefined ? {} : { cursor }) };
    const response = await call('model/list', params);

    if (response.error !== undefined) {
        return undefined;
    }

    const result = readRecord(response.result);
    const page: unknown[] = Array.isArray(result.data) ? result.data as unknown[] : [];
    const allModels = [...models, ...page];
    const nextCursor = typeof result.nextCursor === 'string' ? result.nextCursor : undefined;

    if (nextCursor !== undefined) {
        return readAllModelCatalog(call, nextCursor, allModels, seenCursors);
    }

    return readCodexModelCatalog(allModels);
}

// The skills that ship with Codex. A skill in the workspace or the home of the bot is left out, since the bot could have
// written it without the approval card of a CloudBot skill.
function readBuiltInSkills(answer: CodexMessage): Record<string, unknown>[] {
    const { data } = readRecord(answer.result);
    const entries: unknown[] = Array.isArray(data) ? data : [];
    const skills = entries.flatMap((entry) => {
        const listed = readRecord(entry).skills;

        return Array.isArray(listed) ? listed.map(readRecord) : [];
    });

    return skills.filter(skill => skill.scope === 'system' && skill.enabled === true);
}

function readRecord(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function readId(value: unknown, key: string): string | undefined {
    const record = readRecord(value);
    const inner = readRecord(record[key]);

    return typeof inner.id === 'string' ? inner.id : undefined;
}

function exitsWithin(exited: Promise<unknown>, milliseconds: number): Promise<boolean> {
    const timeout = new Promise<boolean>((resolve) => {
        setTimeout(() => {
            resolve(false);
        }, milliseconds)
            .unref();
    });

    return Promise.race([exited.then(() => true), timeout]);
}

// In Auto and YOLO, Codex decides a tool call alone and never asks CloudBot (seen with codex-cli 0.166.0). So CloudBot
// reviews each call when it reaches the server, and Codex is told not to judge it as well.
function reviewsCallsAtServer(request: TurnRequest): boolean {
    return (request.permissionMode ?? 'ask') !== 'ask';
}

function toolApprovalMode(request: TurnRequest): string {
    return reviewsCallsAtServer(request) ? 'approve' : 'prompt';
}

// The bot's own server for Codex. In Ask every call asks first (prompt), so each one comes to CloudBot as a question.
function toolServerConfig(turn: LoopbackTurn, request: TurnRequest): string[] {
    const prefix = `mcp_servers.${PROFILE_SERVER_NAME}`;
    const approvalMode = toolApprovalMode(request);

    return [
        `${prefix}.url="${turn.mcpUrl}"`,
        `${prefix}.bearer_token_env_var="${TOOL_TOKEN_VARIABLE}"`,
        `${prefix}.default_tools_approval_mode="${approvalMode}"`,
        `${prefix}.tool_timeout_sec=${String(TOOL_TIMEOUT_SECONDS)}`,
    ];
}

// Codex's shell environment policy strips variables named *_TOKEN by default, so the review variables are set
// explicitly for shell commands instead of relaxing the default excludes.
function agyReviewShellConfig(turn: LoopbackTurn): string[] {
    return Object.entries(turn.agyReviewEnvironment)
        .map(([name, value]) => `shell_environment_policy.set.${name}=${JSON.stringify(value)}`);
}

// The review of a connected server's call that reaches the proxy. Returns the refusal reason, or undefined when it may run.
async function reviewRemoteCall(request: TurnRequest, serverName: string, plainToolName: string, input: unknown): Promise<string | undefined> {
    const toolName = `mcp__${serverName}__${plainToolName}`;
    const blockedTools = request.disallowedTools ?? [];

    if (blockedTools.includes(toolName) || blockedTools.includes(`mcp__${serverName}`)) {
        return 'The owner blocked this tool.';
    }

    if (request.reviewToolCall === undefined) {
        return 'Tool calls are not reviewed for this turn.';
    }

    const decision = await request.reviewToolCall({ toolName, input }, request.abortSignal);

    return decision.isAllowed ? undefined : decision.reason;
}

interface RemoteServer {
    name: string;
    gate: ProxyCallGate;
}

// The owner's connected servers, each at a gated proxy address of this turn. Only http servers are added, under a plain
// name, so a name cannot reach another config key. Every call is reviewed, like one of the bot's own server. Each gate is
// added to opened right away, so the caller closes every gate even when a later one fails to open.
function openRemoteServers(request: TurnRequest, callGates: CodexEngineOptions['callGates'], opened: RemoteServer[]): void {
    if (callGates === undefined) {
        return;
    }

    Object.entries(request.mcpServers ?? {})
        .filter((entry): entry is [string, { type: 'http'; url: string }] => entry[1].type === 'http')
        .filter(([name]) => REMOTE_SERVER_NAME_PATTERN.test(name) && name !== PROFILE_SERVER_NAME && name !== AI_MEMORY_SERVER_NAME)
        .forEach(([name, config]) => {
            const reviewCall = reviewsCallsAtServer(request)
                ? (toolName: string, input: unknown) => reviewRemoteCall(request, name, toolName, input)
                : undefined;
            const gate = callGates.openCallGate(config.url, reviewCall);

            if (gate !== undefined) {
                opened.push({ name, gate });
            }
        });
}

// Opens a per-turn proxy call gate for ai-memory in Auto and YOLO modes when the server registered a loopback route,
// so Codex never bypasses _rules/ approval or secret write refusal on direct HTTP memory calls.
function openMemoryGate(
    request: TurnRequest,
    callGates: CodexEngineOptions['callGates'],
    memoryGateAddress: string | undefined,
    opened: RemoteServer[],
): ProxyCallGate | undefined {
    const memory: McpServerConfig | undefined = request.mcpServers?.[AI_MEMORY_SERVER_NAME];

    if (memory?.type !== 'http' || !reviewsCallsAtServer(request) || callGates === undefined || memoryGateAddress === undefined) {
        return undefined;
    }

    const reviewCall = (toolName: string, input: unknown): Promise<string | undefined> => reviewRemoteCall(request, AI_MEMORY_SERVER_NAME, toolName, input);
    const gate = callGates.openCallGate(memoryGateAddress, reviewCall);

    if (gate !== undefined) {
        opened.push({ name: AI_MEMORY_SERVER_NAME, gate });
    }

    return gate;
}

// The memory server runs on loopback in this container. In Ask mode Codex prompts CloudBot before every memory call;
// in Auto and YOLO modes it routes through the server-internal call gate when configured so reviewToolCall still runs.
function memoryServerConfig(request: TurnRequest, memoryGate: ProxyCallGate | undefined): string[] {
    if (memoryGate !== undefined) {
        return [];
    }

    const memory: McpServerConfig | undefined = request.mcpServers?.[AI_MEMORY_SERVER_NAME];

    if (memory?.type !== 'http') {
        return [];
    }

    const prefix = `mcp_servers.${AI_MEMORY_SERVER_NAME}`;
    const approvalMode = toolApprovalMode(request);

    return [
        `${prefix}.url=${JSON.stringify(memory.url)}`,
        `${prefix}.default_tools_approval_mode="${approvalMode}"`,
        ...(reviewsCallsAtServer(request) ? [] : [`${prefix}.tool_timeout_sec=${String(TOOL_TIMEOUT_SECONDS)}`]),
    ];
}

function remoteServerConfig(servers: RemoteServer[], request: TurnRequest): string[] {
    const approvalMode = toolApprovalMode(request);
    // A review at the proxy can wait for the owner's card, as long as a call of the bot's own server.
    const timeoutConfig = (prefix: string): string[] => reviewsCallsAtServer(request) ? [`${prefix}.tool_timeout_sec=${String(TOOL_TIMEOUT_SECONDS)}`] : [];

    return servers.flatMap(({ name, gate }) => {
        const prefix = `mcp_servers.${name}`;

        return [
            `${prefix}.url=${JSON.stringify(gate.address)}`,
            `${prefix}.default_tools_approval_mode="${approvalMode}"`,
            ...timeoutConfig(prefix),
        ];
    });
}

function refuseOnPromptRoute(): Promise<{ isAllowed: false; reason: string }> {
    return Promise.resolve({ isAllowed: false, reason: 'Codex calls are decided by the engine.' });
}

function updatePatch(items: Map<string, CodexThreadItem>, params: unknown): void {
    const record = readRecord(params);
    const itemId = typeof record.itemId === 'string' ? record.itemId : undefined;
    const stored = itemId === undefined ? undefined : items.get(itemId);

    if (itemId === undefined || stored === undefined || !isFileChangeItem(stored) || !Array.isArray(record.changes)) {
        return;
    }

    items.set(itemId, { ...stored, changes: record.changes as CodexFileChange[] });
}

function isPastStepLimit(request: TurnRequest, progress: TurnProgress): boolean {
    return request.maxSteps !== undefined && progress.approvalCount > request.maxSteps;
}

// HOME is a sibling of the Codex home, not the Codex home itself. Then ~ cannot lead to config.toml or auth.json.
function codexUserHomeFor(codexHome: string): string {
    return `${codexHome}${CODEX_USER_HOME_SUFFIX}`;
}

function preparePrivateFolder(folder: string): void {
    // chmod as well, since the umask or an existing folder could leave other modes.
    mkdirSync(folder, { recursive: true, mode: PRIVATE_FOLDER_MODE });
    chmodSync(folder, PRIVATE_FOLDER_MODE);
}

// Runs each turn in its own `codex app-server`, the route with an approval channel. Every command and file change asks
// CloudBot first (approval policy untrusted), and each question goes to the same review as a Claude tool call.
// Not covered yet, see issue #128: the spending limit and the agent user.
class CodexEngine implements AgentRunner {
    private readonly options: CodexEngineOptions;
    private readonly spawnFunction: SpawnFunction;
    private readonly sentPrompts = new Map<string, string>();

    constructor(options: CodexEngineOptions) {
        if (!options.codexPath.startsWith('/')) {
            throw new Error('The Codex path must be absolute.');
        }

        const agentLaunch = options.agentUser === undefined ? undefined : codexAgentLaunch(options.agentUser, options.spawnFunction);

        this.options = agentLaunch === undefined ? options : { ...options, signalProcess: options.signalProcess ?? agentLaunch.signalProcess };
        this.spawnFunction = agentLaunch?.spawnFunction ?? options.spawnFunction ?? spawn;
    }

    async* runTurn(request: TurnRequest): AsyncGenerator<AgentEvent> {
        yield* this.runSession(request, 'turn');
    }

    // Asks Codex to compact the thread of the request. The app server reports the end of the compaction, or its failure.
    async compactSession(request: TurnRequest): Promise<void> {
        for await (const event of this.runSession(request, 'compact')) {
            if (event.type === 'turn_error') {
                throw new Error(event.message);
            }
        }
    }

    // Asks Codex for its skills without a thread.
    async loadCommands(): Promise<void> {
        const workspaceDir = this.options.agentUser === undefined ? this.options.codexHomeFor('setup') : '/tmp';
        const request = { botId: 'setup', workspaceDir, prompt: '', abortSignal: new AbortController().signal };

        for await (const event of this.runSession(request, 'commands')) {
            if (event.type === 'turn_error') {
                throw new Error(event.message);
            }
        }
    }

    private async* runSession(request: TurnRequest, action: SessionAction): AsyncGenerator<AgentEvent> {
        if (request.abortSignal.aborted) {
            return;
        }

        const codexHome = this.options.codexHomeFor(request.botId);
        const userHome = codexUserHomeFor(codexHome);
        const isAgent = this.options.agentUser !== undefined;

        // The agent user runs in the bot's shared workspace, which only the server can make, as for the Claude engine.
        if (isAgent && action !== 'commands') {
            try {
                await prepareAgentWorkspace(request.workspaceDir);
            } catch (error: unknown) {
                console.error('Could not prepare the agent workspace:', error);
                yield { type: 'turn_error', message: 'Could not prepare the agent workspace. Please try again.', isUsageLimit: false };

                return;
            }
        }

        // The agent user's wrapper makes its own CODEX_HOME. The server only prepares the local one.
        if (!isAgent) {
            preparePrivateFolder(codexHome);
            preparePrivateFolder(userHome);
        }

        const tools = request.tools ?? [];
        // In Ask the engine decides MCP calls through its own question, while shell-started agy hooks still review
        // through the loopback turn's /agy-review endpoint using request.reviewToolCall.
        const isReviewedAtServer = reviewsCallsAtServer(request);
        const toolTurn = this.options.loopback === undefined || (action !== 'turn' && tools.length === 0)
            ? undefined
            : this.options.loopback.grantTurn({
                    tools,
                    reviewToolCall: request.reviewToolCall ?? refuseOnPromptRoute,
                    disallowedTools: request.disallowedTools,
                    offersPromptTool: false,
                    reviewsEachCall: isReviewedAtServer,
                });
        // The images of the prompt, and of each message the owner sends while the turn runs.
        const writtenImages: CodexTurnImages[] = [];
        const writeImages = (images: TurnImage[]): string[] => {
            const written = writeCodexTurnImages(isAgent ? this.options.imageRoot ?? request.workspaceDir : codexHome, images, isAgent);

            writtenImages.push(written);

            return written.paths;
        };

        const remoteServers: RemoteServer[] = [];

        // The images are written inside the try, so the tool turn, the gates and the image folder are all cleaned up on any error.
        try {
            openRemoteServers(request, this.options.callGates, remoteServers);
            const memoryGate = openMemoryGate(request, this.options.callGates, this.options.memoryGateAddress, remoteServers);

            const imagePaths = writeImages(request.images ?? []);

            yield* this.runProcess(request, codexHome, userHome, toolTurn, remoteServers, memoryGate, { imagePaths, writeImages }, action);
        } finally {
            toolTurn?.release();
            remoteServers.forEach((server) => {
                server.gate.close();
            });
            writtenImages.forEach((written) => {
                written.remove();
            });
        }
    }

    private async* runProcess(request: TurnRequest, codexHome: string, userHome: string, toolTurn: LoopbackTurn | undefined, remoteServers: RemoteServer[], memoryGate: ProxyCallGate | undefined, { imagePaths, writeImages }: ProcessImages, action: SessionAction): AsyncGenerator<AgentEvent> {
        const hasOwnTools = (request.tools?.length ?? 0) > 0;
        const tokenVariable = toolTurn === undefined || !hasOwnTools ? {} : { [TOOL_TOKEN_VARIABLE]: toolTurn.token };
        const agyReviewEnvironment = toolTurn === undefined ? {} : toolTurn.agyReviewEnvironment;
        const environment = { PATH: childPath(), ...this.options.environment, ...request.extraEnvironment, ...agyReviewEnvironment, ...tokenVariable, HOME: userHome, CODEX_HOME: codexHome };
        const toolConfig = toolTurn === undefined || !hasOwnTools ? [] : toolServerConfig(toolTurn, request);
        const agyReviewConfig = toolTurn === undefined ? [] : agyReviewShellConfig(toolTurn);
        const remoteConfig = [...remoteServerConfig(remoteServers, request), ...memoryServerConfig(request, memoryGate)];
        const args = buildCodexArguments([...toolConfig, ...agyReviewConfig, ...remoteConfig, ...(this.options.extraConfig ?? [])]);
        const child = this.spawnFunction(this.options.codexPath, args, {
            cwd: request.workspaceDir,
            env: environment,
            stdio: ['pipe', 'pipe', 'pipe'],
            shell: false,
            windowsHide: true,
            // The app server leads its own process group, so a stop also ends the commands it started.
            detached: process.platform !== 'win32',
        });
        const stdout = child.stdout;

        if (stdout === null) {
            throw new Error('Codex was started without an output pipe.');
        }

        child.on('error', () => undefined);
        child.stdin?.on('error', () => undefined);
        child.stderr?.resume();

        let hasExited = false;
        const exited = new Promise<void>((resolve) => {
            child.once('exit', () => {
                hasExited = true;
                resolve();
            });
            child.once('error', () => {
                hasExited = true;
                resolve();
            });
        });
        const lines = createInterface({ input: stdout, crlfDelay: Infinity });
        const pending = new Map<CodexRequestId, PendingCall>();
        const items = new Map<string, CodexThreadItem>();
        const decidedItemIds = new Set<string>();
        const progress: TurnProgress = { threadId: undefined, turnId: undefined, isSessionReported: false, isTurnOver: false, toolCount: 0, approvalCount: 0, setupError: undefined, contextTokens: undefined, contextWindow: undefined, isCompaction: action === 'compact' };
        const reviewController = new AbortController();
        let nextId = 0;

        const write = (message: unknown): void => {
            if (!hasExited) {
                child.stdin?.write(`${JSON.stringify(message)}\n`);
            }
        };
        const call = (method: string, params: unknown): Promise<CodexMessage> => {
            nextId += 1;
            const id = nextId;
            const answered = new Promise<CodexMessage>((resolve) => {
                pending.set(id, { resolve });
            });

            write({ jsonrpc: '2.0', id, method, params });

            return answered;
        };
        const signalChild = this.options.signalProcess ?? ((target: ChildProcess, action: SignalAction) => {
            signalProcessTree(target, action, undefined);
        });

        let stopping: Promise<void> | undefined;
        const runStop = async (): Promise<void> => {
            reviewController.abort();

            const isTurnRunning = progress.turnId !== undefined && progress.threadId !== undefined && !progress.isTurnOver;

            if (!hasExited && isTurnRunning) {
                void call('turn/interrupt', { threadId: progress.threadId, turnId: progress.turnId });
            }

            child.stdin?.end();

            const graceMs = isTurnRunning ? INTERRUPT_GRACE_MS : EXIT_GRACE_MS;

            if (!hasExited && !(await exitsWithin(exited, graceMs))) {
                signalChild(child, 'TERM');

                if (!(await exitsWithin(exited, TERM_GRACE_MS))) {
                    signalChild(child, 'KILL');
                    await exitsWithin(exited, KILL_WAIT_MS);
                }
            }

            // The group can outlive the app server, so a command it started is ended too.
            if (process.platform !== 'win32') {
                signalChild(child, 'KILL');
            }

            pending.forEach((entry) => {
                entry.resolve({ error: { code: -1, message: STOPPED_EARLY } });
            });
            pending.clear();
            lines.close();
            stdout.destroy();
        };
        const stopChild = (): Promise<void> => {
            stopping ??= runStop();

            return stopping;
        };
        const stop = { isStopped: false };
        const onAbort = (): void => {
            stop.isStopped = true;
            void stopChild();
        };

        request.abortSignal.addEventListener('abort', onAbort, { once: true });
        if (request.abortSignal.aborted) {
            onAbort();
        }

        const answerRequest = (message: CodexMessage): void => {
            const id = message.id;

            if (id === undefined || message.method === undefined) {
                return;
            }

            const review = request.reviewToolCall ?? (() => Promise.resolve({ isAllowed: false as const, reason: 'Tool calls are not reviewed for this turn.' }));
            const isApproval = APPROVAL_METHODS.includes(message.method);

            if (isApproval) {
                progress.approvalCount += 1;
            }

            const approvalNumber = progress.approvalCount;
            const context = {
                reviewToolCall: review,
                signal: reviewController.signal,
                findItem: (itemId: string) => items.get(itemId),
                timeoutMs: this.options.reviewTimeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS,
                workspaceDir: request.workspaceDir,
                hasStepsLeft: () => request.maxSteps === undefined || approvalNumber <= request.maxSteps,
                toolServer: toolTurn === undefined || !hasOwnTools
                    ? undefined
                    : {
                            name: PROFILE_SERVER_NAME,
                            toolCalls: () => [...items.values()].filter(isMcpToolCallItem),
                            decidedItemIds,
                            blockedTools: request.disallowedTools ?? [],
                            allowCall: (itemId: string, toolName: string, input: unknown) => {
                                toolTurn.allowCall(itemId, toolName, input);
                            },
                        },
                remoteServers: [
                    ...remoteServers.map(({ name, gate }) => ({
                        name,
                        toolCalls: () => [...items.values()].filter(isMcpToolCallItem),
                        decidedItemIds,
                        blockedTools: request.disallowedTools ?? [],
                        // The proxy sends this one call, once. The review names the tool in full, the server knows its own name.
                        allowCall: (itemId: string, toolName: string, input: unknown) => {
                            const plainToolName = toolName.slice(`mcp__${name}__`.length);

                            gate.allowCall(itemId, plainToolName, input);
                        },
                    })),
                    ...(memoryGate === undefined && request.mcpServers?.[AI_MEMORY_SERVER_NAME]?.type === 'http'
                        ? [{
                                name: AI_MEMORY_SERVER_NAME,
                                toolCalls: () => [...items.values()].filter(isMcpToolCallItem),
                                decidedItemIds,
                                blockedTools: request.disallowedTools ?? [],
                                // Codex gates direct memory calls on the elicitation answer itself.
                                allowCall: () => undefined,
                            }]
                        : []),
                ],
            };

            void answerCodexRequest(message.method, message.params, context)
                .catch((): CodexAnswer => ({ result: { decision: 'decline' } }))
                .then((answer) => {
                    write({ jsonrpc: '2.0', id, ...answer });
                });
        };

        const setup = async (): Promise<void> => {
            const initialized = await call('initialize', {
                clientInfo: { name: CLIENT_NAME, title: null, version: CLIENT_VERSION },
                capabilities: { experimentalApi: false, requestAttestation: false },
            });

            if (initialized.error !== undefined) {
                throw new Error(initialized.error.message);
            }

            write({ jsonrpc: '2.0', method: 'initialized' });

            if (this.options.apiKeyLogin !== undefined) {
                const login = await call('account/login/start', { type: 'apiKey', apiKey: this.options.apiKeyLogin });

                if (login.error !== undefined) {
                    throw new Error(login.error.message);
                }
            }

            const modelRevision = request.providerModelRevision ?? this.options.modelCatalogs?.revision('chatgpt');
            const listSkills = async (): Promise<Record<string, unknown>[]> => {
                const answer = await call('skills/list', { cwds: [request.workspaceDir] });

                return readBuiltInSkills(answer);
            };
            const keepCommands = (listed: Record<string, unknown>[]): void => {
                const commands = readCliCommands(listed, 'chatgpt');

                // An error answer has no skills. It leaves the last list.
                if (commands.length > 0 && modelRevision !== undefined) {
                    this.options.modelCatalogs?.setCommands('chatgpt', commands, modelRevision);
                }
            };

            if (action === 'commands') {
                keepCommands(await listSkills());
                progress.isTurnOver = true;
                void stopChild();

                return;
            }

            let modelCatalog = modelRevision === undefined
                ? this.options.modelCatalogs?.get('chatgpt')
                : this.options.modelCatalogs?.getIfRevision('chatgpt', modelRevision);

            if (modelCatalog === undefined) {
                modelCatalog = await readAllModelCatalog(call);

                if (modelCatalog !== undefined) {
                    if (modelRevision === undefined) {
                        this.options.modelCatalogs?.set('chatgpt', modelCatalog);
                    } else {
                        this.options.modelCatalogs?.setIfRevision('chatgpt', modelCatalog, modelRevision);
                    }
                }
            }

            const requestedModel = request.model;
            const selectedModel = modelCatalog === undefined || requestedModel === undefined
                ? undefined
                : requestedModel === null
                    ? modelCatalog.models.some(model => model.id === request.providerDefaultModel)
                        ? request.providerDefaultModel ?? modelCatalog.defaultModel ?? undefined
                        : modelCatalog.defaultModel ?? undefined
                    : modelCatalog.models.some(model => model.id === requestedModel)
                        ? requestedModel
                        : undefined;

            if (requestedModel !== undefined && requestedModel !== null && modelCatalog !== undefined && selectedModel === undefined) {
                throw new Error('The selected Codex model is no longer available.');
            }

            const modelForEffort = selectedModel ?? modelCatalog?.defaultModel;
            const selectedOption = modelCatalog?.models.find(model => model.id === modelForEffort);
            const selectedEffort = modelCatalog === undefined || request.effort === undefined
                ? undefined
                : request.effort === null
                    ? selectedOption === undefined
                        ? request.providerDefaultEffort ?? undefined
                        : [selectedOption.defaultEffort, request.providerDefaultEffort, modelCatalog.defaultEffort].find(effort => effort !== null && effort !== undefined && selectedOption.efforts.includes(effort))
                    : selectedOption?.efforts.includes(request.effort) === true
                        ? request.effort
                        : undefined;

            if (request.effort !== undefined && request.effort !== null && modelCatalog !== undefined && selectedEffort === undefined) {
                throw new Error('The selected Codex effort is no longer available.');
            }

            const threadSettings = {
                cwd: request.workspaceDir,
                ...CODEX_THREAD_MODES[request.permissionMode ?? 'ask'],
                ...(request.systemPrompt === undefined ? {} : { developerInstructions: request.systemPrompt }),
                ...(selectedModel === undefined ? {} : { model: selectedModel }),
            };
            const threadAnswer = request.sessionId
                ? await call('thread/resume', { threadId: request.sessionId, ...threadSettings })
                : await call('thread/start', threadSettings);
            const threadId = readId(threadAnswer.result, 'thread');

            if (threadAnswer.error !== undefined || threadId === undefined) {
                throw new Error(threadAnswer.error?.message ?? START_FAILED);
            }

            progress.threadId = threadId;

            // A resumed thread keeps the instructions it started with, so new ones go in as a developer message.
            const { systemPrompt } = request;

            if (systemPrompt !== undefined) {
                const isPromptChanged = this.sentPrompts.get(threadId) !== systemPrompt;

                if (request.sessionId && isPromptChanged) {
                    const update = { type: 'message', role: 'developer', content: [{ type: 'input_text', text: `${UPDATED_INSTRUCTIONS}${systemPrompt}` }] };

                    await call('thread/inject_items', { threadId, items: [update] });
                }

                this.sentPrompts.set(threadId, systemPrompt);
            }

            // A compaction has no prompt. Its end comes in the notifications of the loop below.
            if (action === 'compact') {
                const compaction = await call('thread/compact/start', { threadId });

                if (compaction.error !== undefined) {
                    throw new Error(compaction.error.message);
                }

                return;
            }

            const skillName = request.isCommand === true ? readCommandName(request.prompt) : undefined;
            const skills = skillName === undefined ? [] : await listSkills();
            const skill = skills.find(listed => listed.name === skillName);

            if (skillName !== undefined && skill === undefined) {
                throw new Error(`Codex no longer offers /${skillName}.`);
            }

            // Codex runs a skill that is named with a $ and passed as its own input. Checked with codex-cli 0.179.0.
            const promptText = skill === undefined ? request.prompt : request.prompt.replace('/', () => '$');
            const skillInputs = skill === undefined ? [] : [{ type: 'skill', name: skill.name, path: skill.path }];
            const imageInputs = imagePaths.map(path => ({ type: 'localImage', path }));
            const textInputs = promptText === '' && imageInputs.length > 0 ? [] : [{ type: 'text', text: promptText, text_elements: [] }];
            const input = [...textInputs, ...skillInputs, ...imageInputs];
            const turnAnswer = await call('turn/start', {
                threadId,
                input,
                ...(selectedModel === undefined ? {} : { model: selectedModel }),
                ...(selectedEffort === undefined ? {} : { effort: selectedEffort }),
            });
            const turnId = readId(turnAnswer.result, 'turn');

            if (turnAnswer.error !== undefined || turnId === undefined) {
                throw new Error(turnAnswer.error?.message ?? START_FAILED);
            }

            progress.turnId = turnId;

            // Nothing waits for the list, so it never slows a turn. Every open call is answered when the process ends.
            if (modelRevision !== undefined) {
                void listSkills()
                    .then(keepCommands);
            }

            // The inbox opens once the turn runs. A stop answers every open call with an error, so a steer never hangs the chat.
            if (request.inbox !== undefined) {
                request.inbox.deliver = async (steered: TurnMessage): Promise<boolean> => {
                    if (progress.isTurnOver || stop.isStopped || hasExited) {
                        return false;
                    }

                    const steeredPaths = writeImages(steered.images ?? []);
                    const steeredImages = steeredPaths.map(path => ({ type: 'localImage', path }));
                    const steeredTextInputs = steered.text === '' && steeredImages.length > 0 ? [] : [{ type: 'text', text: steered.text, text_elements: [] }];
                    const steeredInput = [...steeredTextInputs, ...steeredImages];
                    const answer = await call('turn/steer', { threadId, expectedTurnId: turnId, input: steeredInput });

                    if (answer.error !== undefined) {
                        return false;
                    }

                    // Codex keeps a steered message for the next step of the turn, so an accepted one counts as read.
                    steered.onRead?.();

                    return true;
                };
                request.inbox.onOpen?.();
            }
        };

        // The line iterator is made before the first call, so an answer that comes at once is not lost.
        const lineIterator = lines[Symbol.asyncIterator]();
        const pendingLines = { [Symbol.asyncIterator]: () => lineIterator };

        const setupTimer = setTimeout(() => {
            if (progress.turnId === undefined && progress.setupError === undefined) {
                progress.setupError = SETUP_TIMED_OUT;
                void stopChild();
            }
        }, SETUP_TIMEOUT_MS);

        setupTimer.unref();
        void setup()
            .finally(() => {
                clearTimeout(setupTimer);
            })
            .catch((error: unknown) => {
                progress.setupError = error instanceof Error ? error.message : START_FAILED;
                // The line loop waits on the output, so the process is stopped to end it.
                void stopChild();
            });

        try {
            // The line reader is an async iterator, so `for await` is the only loop form that fits. Plain loops are banned by lint.
            for await (const line of pendingLines) {
                const message = parseLine(line);

                if (message === undefined) {
                    continue;
                }

                // An answer to a call of CloudBot.
                if (message.method === undefined && message.id !== undefined) {
                    const entry = pending.get(message.id);

                    pending.delete(message.id);
                    entry?.resolve(message);
                }

                // A question from Codex, such as an approval. It is answered without holding up the output.
                if (message.method !== undefined && message.id !== undefined) {
                    answerRequest(message);
                }

                // An ask past the step limit is declined, and the turn ends here. Codex would let the model go on asking.
                if (isPastStepLimit(request, progress) && !progress.isTurnOver && !stop.isStopped) {
                    progress.isTurnOver = true;
                    yield { type: 'turn_limit', limit: 'steps' };

                    break;
                }

                if (!progress.isSessionReported && progress.threadId !== undefined) {
                    progress.isSessionReported = true;
                    yield { type: 'session', sessionId: progress.threadId };
                }

                // While stopping, the lines are still read so the answers arrive. Their events are dropped.
                if (message.method === undefined || message.id !== undefined || stop.isStopped) {
                    continue;
                }

                const turnEvents = this.notificationEvents(message, items, progress, request);

                yield* turnEvents;

                if (progress.isTurnOver) {
                    break;
                }
            }
        } finally {
            if (request.inbox !== undefined) {
                request.inbox.deliver = undefined;
            }

            request.abortSignal.removeEventListener('abort', onAbort);
            // Every path ends here, so the group is killed even after a clean end: an approved command may still run in it.
            await stopChild();
        }

        if (stop.isStopped) {
            return;
        }

        if (progress.setupError !== undefined) {
            // Keep the untrusted text of Codex on one quoted line in the log.
            const report = JSON.stringify(progress.setupError);

            console.error('Codex could not start the turn:', report);
            yield { type: 'turn_error', message: START_FAILED, isUsageLimit: false };

            return;
        }

        if (!progress.isTurnOver) {
            yield { type: 'turn_error', message: STOPPED_EARLY, isUsageLimit: false };
        }
    }

    // The events of one notification. Items are kept, so a file change approval can find its changes.
    // The step limit counts the commands and file changes, and stops the turn past it.
    private notificationEvents(message: CodexMessage, items: Map<string, CodexThreadItem>, progress: TurnProgress, request: TurnRequest): AgentEvent[] {
        const method = message.method ?? '';

        if (method === 'turn/completed') {
            const turn = readRecord(message.params).turn as CodexTurn | undefined;
            // A compaction runs alone in its app server, so the turn that completes there is its own.
            const isOwnTurn = progress.isCompaction || turn?.id === progress.turnId;

            if (turn === undefined || !isOwnTurn) {
                return [{ type: 'activity' }];
            }

            progress.isTurnOver = true;

            return mapCodexTurnEnd(turn, progress.contextTokens, progress.contextWindow);
        }

        if (method === 'thread/compacted' && progress.isCompaction) {
            progress.isTurnOver = true;

            return [{ type: 'activity' }];
        }

        const usedTokens = readContextTokens(method, message.params);

        if (usedTokens !== undefined) {
            progress.contextTokens = usedTokens;
        }

        const windowTokens = readContextWindow(method, message.params);

        if (windowTokens !== undefined) {
            progress.contextWindow = effectiveContextWindow(windowTokens, COMPACT_AT_TOKENS);
        }

        // The latest state of each item is kept, so a finished tool call is no longer matched to a new question.
        if (method === 'item/started' || method === 'item/completed') {
            const item = readItem(message.params);

            if (item?.id !== undefined) {
                items.set(item.id, item);
            }
        }

        // A newer patch replaces the stored item with a new object, so a review of the older patch can tell it changed.
        if (method === 'item/fileChange/patchUpdated') {
            updatePatch(items, message.params);
        }

        const events = mapCodexNotification(method, message.params);
        const startedTools = events.filter(event => event.type === 'tool_started').length;

        progress.toolCount += startedTools;

        if (request.maxSteps !== undefined && progress.toolCount > request.maxSteps) {
            progress.isTurnOver = true;

            return [...events, { type: 'turn_limit', limit: 'steps' }];
        }

        return events;
    }
}

export { CodexEngine, buildCodexArguments, codexUserHomeFor, preparePrivateFolder };
export type { CodexEngineOptions };
