import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { McpServerConfig } from '../agent/AgentRunner.ts';
import { DesktopSupervisor } from '../desktop/DesktopSupervisor.ts';
import type { DesktopSpawnFunction } from '../desktop/DesktopSupervisor.ts';
import { fetchMemoryBriefing, fetchMemoryRecapAnchor } from './MemoryBriefing.ts';
import type { FetchMemoryBriefingRequest, MemoryFetchFunction } from './MemoryBriefing.ts';
import {
    buildCompactionHookBatch,
    buildSessionEndHookBatch,
    buildTurnHookBatch,
    sendHookBatch,
} from './MemoryCapture.ts';
import type {
    CompactionCaptureRecord,
    SessionEndCaptureRecord,
    TurnCaptureRecord,
} from './MemoryCapture.ts';
import { DEFAULT_OBSERVATION_RETENTION_DAYS } from './MemorySettings.ts';

// The image installs the binary here. It is root-owned, so the bot user cannot replace it.
const AI_MEMORY_BINARY_PATH = '/usr/local/bin/ai-memory';
const AI_MEMORY_FOLDER_NAME = 'ai-memory';
// A fixed loopback port, so every turn's MCP config can name it. The bot user shares the network of the container.
const AI_MEMORY_PORT = 9226;
const AI_MEMORY_HOST = '127.0.0.1';
const AI_MEMORY_PATH = '/usr/local/bin:/usr/bin:/bin';
const PROBE_INTERVAL_MS = 500;
const PROBE_TIMEOUT_MS = 1_000;
// Bounded wait for a turn that starts right after a server restart, so it never hangs when ai-memory cannot start.
const READY_WAIT_MS = 3_000;
const STOP_GRACE_MS = 5_000;
const STOP_KILL_WAIT_MS = 3_000;
const AI_MEMORY_FEEDBACK_DEMOTION = 0.25;
const AI_MEMORY_QUERY_SIGNAL_WEIGHT = 0.15;
const AI_MEMORY_ASSISTANT_EXCERPT_MAX_BYTES = 2_000;
const AI_MEMORY_PROFILE_DIGEST_MAX_BYTES = 3_000;
const AI_MEMORY_PROFILE_MIN_SESSIONS = 2;
const AI_MEMORY_MAINTENANCE_INTERVAL_SECS = 86_400;
// A standard initialize request. The probe only checks that the server answers it.
const INITIALIZE_BODY = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'cloudbot', version: '1.0.0' } } });

type ProbeFunction = (url: string) => Promise<boolean>;
type ReadyListener = (config: McpServerConfig) => void;

interface WaitUntilReadyOptions {
    timeoutMs?: number | undefined;
    signal?: AbortSignal | undefined;
}

interface AiMemoryConfigOptions {
    isGroup?: boolean | undefined;
    observationRetentionDays?: number | undefined;
}

interface AiMemoryServiceOptions {
    binaryPath: string;
    // The folder of the store and the config. Only the server user writes there.
    folder: string;
    port?: number | undefined;
    isGroup?: boolean | undefined;
    observationRetentionDays?: number | undefined;
    // Tests inject fakes here. Production spawns the binary.
    spawnFunction?: DesktopSpawnFunction | undefined;
    probe?: ProbeFunction | undefined;
    probeTimeoutMs?: number | undefined;
    fetchFunction?: MemoryFetchFunction | undefined;
    log?: ((message: string) => void) | undefined;
}

function memoryBaseUrl(port: number): string {
    return `http://${AI_MEMORY_HOST}:${String(port)}`;
}

function memoryUrl(port: number): string {
    return `${memoryBaseUrl(port)}/mcp`;
}

// The global flags come before serve, as the upstream systemd unit writes them. The server listens on loopback only.
function buildAiMemoryArguments(folder: string, configPath: string, port: number): string[] {
    return ['--data-dir', folder, '--config', configPath, 'serve', '--transport', 'http', '--bind', `${AI_MEMORY_HOST}:${String(port)}`];
}

// Local embeddings download a model on the first start. The bots do not need it, so the server stays offline.
// Feedback demotion lowers stale or wrong pages in search, and query signals boost pages that proved useful.
// Handoffs stay in offer mode so parallel conversations never steal each other's baton.
// Personal profile learning is enabled only in personal instances and stays off in shared groups.
function renderAiMemoryConfig(options: AiMemoryConfigOptions = {}): string {
    const isGroup = options.isGroup === true;
    const retentionDays = options.observationRetentionDays ?? DEFAULT_OBSERVATION_RETENTION_DAYS;
    const profileLines = isGroup
        ? [
                '[profile]',
                'enabled = false',
                'inject_on_session_start = false',
            ]
        : [
                '[profile]',
                'enabled = true',
                'inject_on_session_start = true',
                `digest_max_bytes = ${String(AI_MEMORY_PROFILE_DIGEST_MAX_BYTES)}`,
                'harvest_prompts = "interactive"',
                `min_sessions = ${String(AI_MEMORY_PROFILE_MIN_SESSIONS)}`,
            ];

    return [
        'embedding_provider = "none"',
        'capture_assistant = true',
        `assistant_excerpt_max_bytes = ${String(AI_MEMORY_ASSISTANT_EXCERPT_MAX_BYTES)}`,
        '',
        '[retrieval]',
        `feedback_demotion = ${String(AI_MEMORY_FEEDBACK_DEMOTION)}`,
        `query_signal_weight = ${String(AI_MEMORY_QUERY_SIGNAL_WEIGHT)}`,
        '',
        '[ingest]',
        'index_file_paths = true',
        '',
        '[handoff]',
        'claim_on_session_start = false',
        'deliver_on_session_start = true',
        'create_on_session_end = true',
        '',
        '[decay]',
        // Keep automatic wiki page eviction off so scheduled maintenance stays report-only for pages.
        // Raw observations of already-consolidated sessions still prune past observation_retention_days.
        'cold_threshold = 0.0',
        `observation_retention_days = ${String(retentionDays)}`,
        '',
        '[maintenance]',
        `lint_interval_secs = ${String(AI_MEMORY_MAINTENANCE_INTERVAL_SECS)}`,
        'lint_llm_interval_secs = 0',
        `forget_sweep_interval_secs = ${String(AI_MEMORY_MAINTENANCE_INTERVAL_SECS)}`,
        '',
        '[auto_improve]',
        'require_approval = true',
        'require_approval_prefixes = ["_rules/"]',
        '',
        ...profileLines,
        '',
    ].join('\n');
}

// The memory process has its own home and receives only the variables it needs.
function spawnAiMemory(folder: string, readToken: () => string): DesktopSpawnFunction {
    return (command, args) => spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'], shell: false, env: { HOME: folder, PATH: AI_MEMORY_PATH, AI_MEMORY_AUTH_TOKEN: readToken() } });
}

// The mode of mkdir and writeFile applies only when the item is made, so an existing one is set again.
function prepareFolder(folder: string, configPath: string, configOptions: AiMemoryConfigOptions): void {
    const configText = renderAiMemoryConfig(configOptions);

    mkdirSync(folder, { recursive: true, mode: 0o700 });
    chmodSync(folder, 0o700);
    writeFileSync(configPath, configText, { mode: 0o600 });
    chmodSync(configPath, 0o600);
}

// Any answer to the initialize request means the store is open and the server listens. No answer means it is not up yet.
async function probeAiMemory(url: string, fetchLocal: MemoryFetchFunction): Promise<boolean> {
    try {
        const response = await fetchLocal(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'accept': 'application/json, text/event-stream' },
            body: INITIALIZE_BODY,
            signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        });
        const isUp = response.ok;

        // A stream answer may never end, so its body is dropped without blocking readiness.
        void response.body?.cancel()
            .catch(() => undefined);

        return isUp;
    } catch {
        // No answer is the normal state before the server starts, so it is not an error.
        return false;
    }
}

// Guards every probe call with a hard timeout and catches rejections so a stuck or throwing probe never stalls polling.
function runBoundedProbe(probe: ProbeFunction, url: string, timeoutMs: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
        let isSettled = false;
        const finish = (isUp: boolean): void => {
            if (isSettled) {
                return;
            }

            isSettled = true;
            clearTimeout(timer);
            resolve(isUp);
        };
        const timer = setTimeout(() => {
            finish(false);
        }, timeoutMs);

        timer.unref();
        Promise.resolve()
            .then(() => probe(url))
            .then(
                (isUp) => {
                    finish(isUp);
                },
                () => {
                    finish(false);
                },
            );
    });
}

// Runs the memory server beside the server process. The restart loop is the one the desktop uses. Turns can wait briefly
// for readiness right after a restart and live CLI processes can attach once readiness arrives later.
class AiMemoryService {
    private readonly binaryPath: string;
    private readonly baseUrl: string;
    private readonly url: string;
    private readonly probe: ProbeFunction;
    private readonly probeTimeoutMs: number;
    private authToken = '';
    private readonly fetchFunction: MemoryFetchFunction;
    private readonly spawnFunction: DesktopSpawnFunction;
    private readonly supervisor: DesktopSupervisor;
    private readonly folder: string;
    private readonly configPath: string;
    private readonly isGroup: boolean;
    private readonly log: (message: string) => void;
    private readonly readyListeners = new Set<ReadyListener>();
    private readonly stopWaiters = new Set<() => void>();
    private observationRetentionDays: number;
    private child: ChildProcess | undefined;
    private pollTimer: NodeJS.Timeout | undefined;
    private lifecycleGeneration = 0;
    private retentionUpdateChain: Promise<void> = Promise.resolve();
    private pendingStopPromise: Promise<void> | undefined;
    private isStarted = false;
    private isListening = false;

    constructor(options: AiMemoryServiceOptions) {
        const port = options.port ?? AI_MEMORY_PORT;
        const configPath = join(options.folder, 'config.toml');

        this.binaryPath = options.binaryPath;
        this.folder = options.folder;
        this.configPath = configPath;
        this.isGroup = options.isGroup === true;
        this.observationRetentionDays = options.observationRetentionDays ?? DEFAULT_OBSERVATION_RETENTION_DAYS;
        this.baseUrl = memoryBaseUrl(port);
        this.url = memoryUrl(port);
        this.probe = options.probe ?? (url => probeAiMemory(url, this.fetchLocal));
        this.probeTimeoutMs = options.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
        this.fetchFunction = options.fetchFunction ?? fetch;
        this.spawnFunction = options.spawnFunction ?? spawnAiMemory(options.folder, () => this.authToken);
        this.log = options.log ?? console.error;
        this.supervisor = new DesktopSupervisor({
            label: 'ai-memory',
            desktopCommand: { command: options.binaryPath, args: buildAiMemoryArguments(options.folder, configPath, port) },
            spawnFunction: (command, args) => this.spawnServer(command, args),
            log: this.log,
        });
    }

    getBinaryPath(): string {
        return this.binaryPath;
    }

    // Only CloudBot's server and backup command authenticate to the memory process.
    readToken(): string {
        if (!this.isListening) {
            throw new Error('The memory server is unavailable.');
        }

        return this.authToken;
    }

    readonly fetchLocal: MemoryFetchFunction = (input, init) => {
        const target = new URL(input instanceof Request ? input.url : input);

        if (target.origin !== this.baseUrl) {
            return Promise.reject(new Error('Memory requests must stay on the local service.'));
        }

        const headers = new Headers(init?.headers);

        headers.set('Authorization', `Bearer ${this.authToken}`);

        return this.fetchFunction(input, { ...init, headers, redirect: 'error' });
    };

    storeFolder(): string {
        return this.folder;
    }

    configFilePath(): string {
        return this.configPath;
    }

    serverBaseUrl(): string {
        return this.baseUrl;
    }

    isGroupInstance(): boolean {
        return this.isGroup;
    }

    isReady(): boolean {
        return this.isListening;
    }

    start(): void {
        try {
            prepareFolder(this.folder, this.configPath, {
                isGroup: this.isGroup,
                observationRetentionDays: this.observationRetentionDays,
            });
        } catch {
            this.log('Could not prepare the ai-memory folder, so ai-memory stays off.');

            return;
        }

        this.lifecycleGeneration += 1;
        this.isStarted = true;
        this.supervisor.start();
    }

    // Applies an updated observation retention setting to config.toml and restarts ai-memory if it is running.
    async setObservationRetentionDays(days: number): Promise<void> {
        const nextUpdate = this.retentionUpdateChain.then(async () => {
            this.observationRetentionDays = days;

            if (!this.isStarted) {
                try {
                    prepareFolder(this.folder, this.configPath, {
                        isGroup: this.isGroup,
                        observationRetentionDays: this.observationRetentionDays,
                    });
                } catch {
                    // Folder preparation errors are reported on the next start.
                }

                return;
            }

            const generationAtStart = this.lifecycleGeneration;

            await this.stopProcessAndWait();

            // Do not restart ai-memory if an explicit stop or shutdown ran while waiting for exit.
            if (this.lifecycleGeneration !== generationAtStart) {
                return;
            }

            this.start();
            await this.waitUntilReady({ timeoutMs: READY_WAIT_MS });
        });

        this.retentionUpdateChain = nextUpdate.catch(() => undefined);
        await nextUpdate;
    }

    stop(): void {
        this.lifecycleGeneration += 1;
        this.stopCurrentProcess();
    }

    // Stops the server and waits until the child process actually exits, which ai-memory restore requires.
    async stopAndWait(graceMs = STOP_GRACE_MS): Promise<void> {
        this.lifecycleGeneration += 1;
        await this.stopProcessAndWait(graceMs);
    }

    private stopCurrentProcess(): void {
        this.isStarted = false;
        this.supervisor.stop();
        this.child = undefined;
        this.isListening = false;
        this.clearPollTimer();
        this.releaseWaiters();
    }

    private async stopProcessAndWait(graceMs = STOP_GRACE_MS): Promise<void> {
        const runningChild = this.child;

        this.stopCurrentProcess();

        if (runningChild === undefined || typeof runningChild.exitCode === 'number' || typeof runningChild.signalCode === 'string') {
            if (this.pendingStopPromise !== undefined) {
                await this.pendingStopPromise;
            }

            return;
        }

        const exitPromise = new Promise<void>((resolve) => {
            let isDone = false;
            const finish = (): void => {
                if (isDone) {
                    return;
                }

                isDone = true;
                clearTimeout(killTimer);
                clearTimeout(giveUpTimer);
                runningChild.removeListener('exit', finish);
                runningChild.removeListener('close', finish);
                runningChild.removeListener('error', finish);
                resolve();
            };
            const killTimer = setTimeout(() => {
                try {
                    runningChild.kill('SIGKILL');
                } catch {
                    finish();
                }
            }, graceMs);
            const giveUpTimer = setTimeout(finish, graceMs + STOP_KILL_WAIT_MS);

            killTimer.unref();
            giveUpTimer.unref();
            runningChild.once('exit', finish);
            runningChild.once('close', finish);
            runningChild.once('error', finish);
        })
            .finally(() => {
                if (this.pendingStopPromise === exitPromise) {
                    this.pendingStopPromise = undefined;
                }
            });

        this.pendingStopPromise = exitPromise;
        await exitPromise;
    }

    // The entry for a turn's MCP config, or undefined while the server does not answer.
    serverConfig(): McpServerConfig | undefined {
        return this.isListening ? { type: 'http', url: this.url } : undefined;
    }

    // Fetches a short, untrusted-data framed session-start context (profile digest, handoff offer and project brief)
    // while the server answers.
    fetchBriefing(projectId: string, options: FetchMemoryBriefingRequest = {}): Promise<string | undefined> {
        if (!this.isListening) {
            return Promise.resolve(undefined);
        }

        return fetchMemoryBriefing({
            baseUrl: this.baseUrl,
            projectId,
            lineage: options.lineage,
            agent: options.agent,
            cwd: options.cwd,
            source: options.source,
            signal: options.signal,
            fetchFunction: this.fetchLocal,
        });
    }

    // Fetches a short, untrusted-data framed post-compaction anchor for a compacted session while the server answers.
    fetchRecapAnchor(sessionId: string, options: { signal?: AbortSignal | undefined } = {}): Promise<string | undefined> {
        if (!this.isListening) {
            return Promise.resolve(undefined);
        }

        return fetchMemoryRecapAnchor({
            baseUrl: this.baseUrl,
            sessionId,
            signal: options.signal,
            fetchFunction: this.fetchLocal,
        });
    }

    // Sends a sanitized turn lifecycle batch to POST /hook/batch while the server answers.
    captureTurn(record: TurnCaptureRecord, options: { signal?: AbortSignal | undefined } = {}): Promise<boolean> {
        if (!this.isListening) {
            return Promise.resolve(false);
        }

        const items = buildTurnHookBatch(record);

        return sendHookBatch({
            baseUrl: this.baseUrl,
            items,
            signal: options.signal,
            fetchFunction: this.fetchLocal,
        });
    }

    // Sends PreCompact and PostCompaction markers so post-compaction recaps match the compacted session.
    captureCompaction(record: CompactionCaptureRecord, options: { signal?: AbortSignal | undefined } = {}): Promise<boolean> {
        if (!this.isListening) {
            return Promise.resolve(false);
        }

        const items = buildCompactionHookBatch(record);

        return sendHookBatch({
            baseUrl: this.baseUrl,
            items,
            signal: options.signal,
            fetchFunction: this.fetchLocal,
        });
    }

    // Sends SessionEnd inline via /hook/batch so deterministic session synthesis and auto-handoff complete before the next session starts.
    captureSessionEnd(record: SessionEndCaptureRecord, options: { signal?: AbortSignal | undefined } = {}): Promise<boolean> {
        if (!this.isListening) {
            return Promise.resolve(false);
        }

        const items = buildSessionEndHookBatch(record);

        return sendHookBatch({
            baseUrl: this.baseUrl,
            items,
            signal: options.signal,
            fetchFunction: this.fetchLocal,
        });
    }

    // Waits up to a short bounded timeout for ai-memory to answer after a start or restart.
    waitUntilReady(options: WaitUntilReadyOptions = {}): Promise<McpServerConfig | undefined> {
        const current = this.serverConfig();

        if (current !== undefined) {
            return Promise.resolve(current);
        }

        const signal = options.signal;

        if (!this.isStarted || signal?.aborted === true) {
            return Promise.resolve(undefined);
        }

        const timeoutMs = options.timeoutMs ?? READY_WAIT_MS;

        if (timeoutMs <= 0) {
            return Promise.resolve(undefined);
        }

        return new Promise<McpServerConfig | undefined>((resolve) => {
            let isSettled = false;
            const settle = (config: McpServerConfig | undefined): void => {
                if (isSettled) {
                    return;
                }

                isSettled = true;
                clearTimeout(timer);
                unsubscribe();
                this.stopWaiters.delete(onStop);
                signal?.removeEventListener('abort', onAbort);
                resolve(config);
            };
            const onStop = (): void => {
                settle(undefined);
            };
            const onAbort = (): void => {
                settle(undefined);
            };
            const unsubscribe = this.onReady((config) => {
                settle(config);
            });
            const timer = setTimeout(() => {
                const latest = this.serverConfig();

                settle(latest);
            }, timeoutMs);

            timer.unref();
            this.stopWaiters.add(onStop);
            signal?.addEventListener('abort', onAbort, { once: true });
        });
    }

    // Notifies listeners whenever ai-memory finishes starting and answers initialize.
    onReady(listener: ReadyListener): () => void {
        this.readyListeners.add(listener);

        return () => {
            this.readyListeners.delete(listener);
        };
    }

    private clearPollTimer(): void {
        if (this.pollTimer !== undefined) {
            clearTimeout(this.pollTimer);
            this.pollTimer = undefined;
        }
    }

    private releaseWaiters(): void {
        const waiters = [...this.stopWaiters];

        this.stopWaiters.clear();
        waiters.forEach((waiter) => {
            waiter();
        });
    }

    private notifyReady(): void {
        const config = this.serverConfig();

        if (config === undefined) {
            return;
        }

        const listeners = [...this.readyListeners];

        listeners.forEach((listener) => {
            try {
                listener(config);
            } catch {
                // One listener failing must not stop other turns from hearing that memory is ready.
            }
        });
    }

    private markChildEnded(child: ChildProcess): void {
        // A child that was already replaced or stopped leaves the state to the newer one.
        if (this.child === child) {
            this.child = undefined;
            this.isListening = false;
            this.clearPollTimer();
        }
    }

    private spawnServer(command: string, args: string[]): ChildProcess {
        // A listener that took the port during an outage must never learn a bearer valid for the next child.
        this.authToken = randomBytes(32)
            .toString('hex');
        const child = this.spawnFunction(command, args);

        this.clearPollTimer();
        this.child = child;
        this.isListening = false;
        child.once('exit', () => {
            this.markChildEnded(child);
        });
        child.once('close', () => {
            this.markChildEnded(child);
        });
        child.once('error', () => {
            this.markChildEnded(child);
        });
        this.pollUntilListening(child);

        return child;
    }

    // Asks the server each interval until it answers. A child that exited or was replaced is not asked again.
    private pollUntilListening(child: ChildProcess): void {
        if (this.child !== child) {
            return;
        }

        void runBoundedProbe(this.probe, this.url, this.probeTimeoutMs)
            .then((isUp) => {
                if (this.child !== child) {
                    return;
                }

                if (isUp) {
                    this.clearPollTimer();
                    this.isListening = true;
                    this.notifyReady();

                    return;
                }

                this.clearPollTimer();
                this.pollTimer = setTimeout(() => {
                    this.pollTimer = undefined;
                    this.pollUntilListening(child);
                }, PROBE_INTERVAL_MS);
                this.pollTimer.unref();
            });
    }
}

// Returns undefined when the switch is off or the image has no binary, so the turns stay as they were before memory.
function createAiMemoryService(options: {
    isEnabled: boolean;
    dataDir: string;
    isGroup?: boolean | undefined;
    observationRetentionDays?: number | undefined;
    binaryPath?: string | undefined;
    binaryExists?: ((path: string) => boolean) | undefined;
}): AiMemoryService | undefined {
    if (!options.isEnabled) {
        return undefined;
    }

    const binaryPath = options.binaryPath ?? AI_MEMORY_BINARY_PATH;
    const hasBinary = (options.binaryExists ?? existsSync)(binaryPath);

    if (!hasBinary) {
        console.warn(`ai-memory is off, because ${binaryPath} is not installed.`);

        return undefined;
    }

    const folder = join(options.dataDir, AI_MEMORY_FOLDER_NAME);

    return new AiMemoryService({
        binaryPath,
        folder,
        isGroup: options.isGroup,
        observationRetentionDays: options.observationRetentionDays,
    });
}

export {
    AI_MEMORY_ASSISTANT_EXCERPT_MAX_BYTES,
    AI_MEMORY_BINARY_PATH,
    AI_MEMORY_FEEDBACK_DEMOTION,
    AI_MEMORY_MAINTENANCE_INTERVAL_SECS,
    AI_MEMORY_PATH,
    AI_MEMORY_PORT,
    AI_MEMORY_PROFILE_DIGEST_MAX_BYTES,
    AI_MEMORY_PROFILE_MIN_SESSIONS,
    AI_MEMORY_QUERY_SIGNAL_WEIGHT,
    AiMemoryService,
    READY_WAIT_MS,
    buildAiMemoryArguments,
    createAiMemoryService,
    renderAiMemoryConfig,
};
export type { AiMemoryConfigOptions, AiMemoryServiceOptions, ProbeFunction, ReadyListener, WaitUntilReadyOptions };
