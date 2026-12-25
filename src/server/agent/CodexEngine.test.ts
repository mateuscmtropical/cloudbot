import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import type { AgentEvent } from './AgentEvent.ts';
import type { ToolCallDecision, TurnInbox, TurnRequest } from './AgentRunner.ts';
import { COMPACT_AT_TOKENS } from './compactionLimits.ts';
import { CodexEngine, buildCodexArguments } from './CodexEngine.ts';
import { ProviderModelCatalogs } from '../providers/ProviderModelCatalogs.ts';
import type { SpawnFunction } from './ClaudeCliEngine.ts';
import type { LoopbackToolServer, LoopbackTurnGrant } from './createLoopbackToolServer.ts';
import type { ProxyCallReview } from '../apps/AppProxy.ts';

interface SentMessage {
    id?: number;
    method?: string;
    params?: Record<string, unknown>;
    result?: unknown;
}

// A stand-in for `codex app-server`. It answers the setup calls, then plays the turn the test gives it.
class FakeAppServer extends EventEmitter {
    readonly stdin = new PassThrough();
    readonly stdout = new PassThrough();
    readonly stderr = new PassThrough();
    readonly sent: SentMessage[] = [];
    pid = 4242;
    private readonly onTurn: (server: FakeAppServer) => void;
    private readonly failThreadStart: boolean;
    private readonly modelList: unknown;

    constructor(onTurn: (server: FakeAppServer) => void, failThreadStart = false, modelList: unknown = { data: [] }) {
        super();
        this.onTurn = onTurn;
        this.failThreadStart = failThreadStart;
        this.modelList = modelList;
        let buffer = '';

        this.stdin.on('data', (chunk: Buffer) => {
            buffer += chunk.toString('utf8');
            const parts = buffer.split('\n');

            buffer = parts.pop() ?? '';
            parts.filter(part => part !== '')
                .forEach((part) => {
                    this.receive(JSON.parse(part) as SentMessage);
                });
        });
        this.stdin.on('finish', () => {
            this.exit();
        });
    }

    say(message: unknown): void {
        this.stdout.write(`${JSON.stringify(message)}\n`);
    }

    exit(): void {
        if (!this.stdout.writableEnded) {
            this.stdout.end();
            this.emit('exit', 0);
        }
    }

    private receive(message: SentMessage): void {
        this.sent.push(message);

        if (message.method === 'initialize') {
            this.say({ id: message.id, result: { userAgent: 'fake', codexHome: '/x', platformFamily: 'unix', platformOs: 'linux' } });
        }

        if (message.method === 'account/login/start') {
            this.say({ id: message.id, result: { type: 'apiKey' } });
        }

        if (message.method === 'model/list') {
            this.say({ id: message.id, result: this.modelList });
        }

        if (message.method === 'thread/start' || message.method === 'thread/resume') {
            if (this.failThreadStart) {
                this.say({ id: message.id, error: { code: -32600, message: 'bad config' } });

                return;
            }

            const threadId = typeof message.params?.threadId === 'string' ? message.params.threadId : 'thread-1';

            this.say({ id: message.id, result: { thread: { id: threadId } } });
        }

        if (message.method === 'thread/inject_items') {
            this.say({ id: message.id, result: {} });
        }

        if (message.method === 'turn/start') {
            this.say({ id: message.id, result: { turn: { id: 'turn-1', status: 'inProgress' } } });
            this.say({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 'turn-1' } } });
            this.onTurn(this);
        }

        if (message.method === 'skills/list') {
            this.say({ id: message.id, result: { data: [{ cwd: '/work', errors: [], skills: [
                { name: 'review-agent', description: 'Find bugs', path: '/x/skills/.system/review-agent/SKILL.md', scope: 'system', enabled: true },
                { name: 'off', description: '', path: '/x/skills/.system/off/SKILL.md', scope: 'system', enabled: false },
                { name: 'planted', description: '', path: '/work/.agents/skills/planted/SKILL.md', scope: 'repo', enabled: true },
            ] }] } });
        }

        if (message.method === 'turn/steer') {
            this.say({ id: message.id, result: { turnId: 'turn-1' } });
        }

        // The compaction answers at once, and the test decides how it ends.
        if (message.method === 'thread/compact/start') {
            this.say({ id: message.id, result: {} });
            this.onTurn(this);
        }

        if (message.method === 'turn/interrupt') {
            this.say({ id: message.id, result: {} });
            this.say({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'interrupted', error: null, durationMs: null } } });
        }
    }
}

function completeTurn(server: FakeAppServer): void {
    server.say({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', error: null, durationMs: 50 } } });
}

function makeEngine(onTurn: (server: FakeAppServer) => void, options: { failThreadStart?: boolean; loopback?: LoopbackToolServer; environment?: Record<string, string>; apiKeyLogin?: string; modelList?: unknown; modelCatalogs?: ProviderModelCatalogs; onOpenGate?: (reviewCall: ProxyCallReview | undefined) => void; memoryGateAddress?: string } = {}): {
    engine: CodexEngine;
    servers: FakeAppServer[];
    spawnOptions: SpawnOptions[];
    spawnArgs: string[][];
    signals: string[];
    home: string;
    gates: { allowed: unknown[][]; closed: string[] };
} {
    const gates: { allowed: unknown[][]; closed: string[] } = { allowed: [], closed: [] };
    // A stand-in for the app proxy. An address ending in key9 is not one it gave out.
    const callGates = {
        openCallGate: (address: string, reviewCall?: ProxyCallReview) => {
            options.onOpenGate?.(reviewCall);

            return address.endsWith('key9')
                ? undefined
                : {
                        address: `${address}/gate`,
                        allowCall: (...call: unknown[]) => {
                            gates.allowed.push(call);
                        },
                        close: () => {
                            gates.closed.push(address);
                        },
                    };
        },
    };
    const servers: FakeAppServer[] = [];
    const spawnOptions: SpawnOptions[] = [];
    const spawnArgs: string[][] = [];
    const signals: string[] = [];
    const home = join(mkdtempSync(join(tmpdir(), 'cloudbot-codex-test-')), 'codex-home');
    const spawnFunction: SpawnFunction = (_command, args, spawned) => {
        const server = new FakeAppServer(onTurn, options.failThreadStart, options.modelList);

        servers.push(server);
        spawnOptions.push(spawned);
        spawnArgs.push(args);

        return server as unknown as ChildProcess;
    };
    const engine = new CodexEngine({
        codexPath: '/usr/local/bin/codex',
        codexHomeFor: () => home,
        environment: options.environment ?? { PATH: '/usr/bin' },
        loopback: options.loopback,
        callGates,
        memoryGateAddress: options.memoryGateAddress,
        apiKeyLogin: options.apiKeyLogin,
        modelCatalogs: options.modelCatalogs,
        spawnFunction,
        signalProcess: (_child, action) => {
            signals.push(action);
        },
    });

    return { engine, servers, spawnOptions, spawnArgs, signals, home, gates };
}

function makeRequest(overrides: Partial<TurnRequest> = {}): TurnRequest {
    return { botId: 'bot-1', workspaceDir: tmpdir(), prompt: 'hello', abortSignal: new AbortController().signal, ...overrides };
}

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
    const collected: AgentEvent[] = [];

    // The events are an async iterator, so `for await` is the only loop form that fits.
    for await (const event of events) {
        collected.push(event);
    }

    return collected;
}

function significant(events: AgentEvent[]): AgentEvent[] {
    return events.filter(event => event.type !== 'activity');
}

describe('buildCodexArguments', () => {
    it('signs in with the placeholder key before the thread when it runs on an API key', async () => {
        const { engine, servers } = makeEngine(completeTurn, { apiKeyLogin: 'cloudbot-key-proxy' });

        await collect(engine.runTurn(makeRequest()));
        const methods = servers[0]?.sent.map(message => message.method)
            .filter(method => method !== undefined);
        const login = servers[0]?.sent.find(message => message.method === 'account/login/start');

        expect(methods?.slice(0, 4))
            .toEqual(['initialize', 'initialized', 'account/login/start', 'model/list']);
        expect(login?.params)
            .toEqual({ type: 'apiKey', apiKey: 'cloudbot-key-proxy' });
    });

    it('runs the app server with the built-ins that have no approval turned off, and the tool token and CODEX_HOME kept out of commands', () => {
        expect(buildCodexArguments([]))
            .toEqual(['app-server', '-c', 'web_search="disabled"', '-c', 'features.view_image=false', '-c', 'features.multi_agent=false', '-c', 'features.goals=false', '-c', 'shell_environment_policy.exclude=["CLOUDBOT_TOOLS_TOKEN","CODEX_HOME"]', '-c', 'model_auto_compact_token_limit=400000']);
    });
});

describe('CodexEngine', () => {
    it('refuses a relative Codex path', () => {
        expect(() => new CodexEngine({ codexPath: 'codex', codexHomeFor: () => '/x' }))
            .toThrow('absolute');
    });

    it.each([
        ['auto', { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' }],
        ['yolo', { approvalPolicy: 'never', sandbox: 'danger-full-access' }],
    ] as const)('starts the thread for the %s choice', async (permissionMode, expected) => {
        const { engine, servers } = makeEngine((server) => {
            completeTurn(server);
        });

        await collect(engine.runTurn(makeRequest({ permissionMode })));

        const threadStart = servers[0]?.sent.find(message => message.method === 'thread/start');

        expect(threadStart?.params)
            .toMatchObject(expected);
    });

    it('hands an owner message to the running turn, and closes the inbox when the turn ends', async () => {
        const inbox: TurnInbox = {};
        const delivered: boolean[] = [];
        const { engine, servers } = makeEngine((server) => {
            // The inbox opens right after the turn answers, so it is read a moment later.
            setTimeout(() => {
                void Promise.resolve(inbox.deliver?.({ text: 'one more thing' }))
                    .then((isDelivered) => {
                        delivered.push(isDelivered === true);
                        completeTurn(server);
                    });
            }, 10);
        });

        await collect(engine.runTurn(makeRequest({ inbox })));

        const steer = servers[0]?.sent.find(message => message.method === 'turn/steer');

        expect(steer?.params)
            .toEqual({ threadId: 'thread-1', expectedTurnId: 'turn-1', input: [{ type: 'text', text: 'one more thing', text_elements: [] }] });
        expect(delivered)
            .toEqual([true]);
        expect(inbox.deliver)
            .toBeUndefined();
    });

    it('starts a thread that asks before every call, streams the turn and reports the thread as the session', async () => {
        const { engine, servers, spawnOptions, home } = makeEngine((server) => {
            server.say({ method: 'item/agentMessage/delta', params: { itemId: 'm', delta: 'Hi' } });
            server.say({ method: 'item/completed', params: { item: { type: 'agentMessage', id: 'm', text: 'Hi' } } });
            completeTurn(server);
        });

        const events = await collect(engine.runTurn(makeRequest({ systemPrompt: 'You are Ana.' })));
        const threadStart = servers[0]?.sent.find(message => message.method === 'thread/start');
        const turnStart = servers[0]?.sent.find(message => message.method === 'turn/start');

        expect(significant(events))
            .toEqual([
                { type: 'session', sessionId: 'thread-1' },
                { type: 'text_delta', text: 'Hi' },
                { type: 'text', text: 'Hi' },
                { type: 'turn_finished', durationMs: 50 },
            ]);
        expect(threadStart?.params)
            .toMatchObject({ approvalPolicy: 'untrusted', sandbox: 'workspace-write', developerInstructions: 'You are Ana.' });
        expect(turnStart?.params)
            .toEqual({ threadId: 'thread-1', input: [{ type: 'text', text: 'hello', text_elements: [] }] });
        expect(spawnOptions[0]?.env)
            .toEqual({ PATH: '/usr/bin', HOME: `${home}-home`, CODEX_HOME: home });
    });

    it('loads the Codex catalog and sends the selected model and effort before the first prompt', async () => {
        const catalogs = new ProviderModelCatalogs();
        const modelList = {
            data: [
                { id: 'gpt-6-luna', model: 'gpt-6-luna', displayName: 'GPT-6 Luna', isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Fast' }, { reasoningEffort: 'medium', description: 'Balanced' }] },
                { id: 'gpt-6-sol', model: 'gpt-6-sol', displayName: 'GPT-6 Sol', isDefault: true, defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'Deep' }] },
            ],
            nextCursor: null,
        };
        const { engine, servers } = makeEngine(completeTurn, { modelList, modelCatalogs: catalogs });

        await collect(engine.runTurn(makeRequest({ model: 'gpt-6-luna', effort: 'low' })));

        const threadStart = servers[0]?.sent.find(message => message.method === 'thread/start');
        const turnStart = servers[0]?.sent.find(message => message.method === 'turn/start');

        expect(threadStart?.params)
            .toMatchObject({ model: 'gpt-6-luna' });
        expect(turnStart?.params)
            .toMatchObject({ model: 'gpt-6-luna', effort: 'low' });
        expect(catalogs.get('chatgpt')?.models.map(model => model.id))
            .toEqual(['gpt-6-luna', 'gpt-6-sol']);
    });

    it('sends the Codex provider defaults when a saved model and effort are cleared', async () => {
        const modelList = {
            data: [
                { id: 'gpt-6-luna', model: 'gpt-6-luna', displayName: 'GPT-6 Luna', isDefault: false, defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Fast' }] },
                { id: 'gpt-6-sol', model: 'gpt-6-sol', displayName: 'GPT-6 Sol', isDefault: true, defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'Deep' }] },
            ],
        };
        const { engine, servers } = makeEngine(completeTurn, { modelList });

        await collect(engine.runTurn(makeRequest({
            model: null,
            effort: null,
            providerDefaultModel: 'gpt-6-sol',
            providerDefaultEffort: 'high',
        })));

        expect(servers[0]?.sent.find(message => message.method === 'thread/start')?.params)
            .toMatchObject({ model: 'gpt-6-sol' });
        expect(servers[0]?.sent.find(message => message.method === 'turn/start')?.params)
            .toMatchObject({ model: 'gpt-6-sol', effort: 'high' });
    });

    it('falls back to current Codex defaults when saved provider defaults are no longer offered', async () => {
        const modelList = {
            data: [
                { id: 'gpt-6-nova', model: 'gpt-6-nova', displayName: 'GPT-6 Nova', isDefault: true, defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Fast' }] },
            ],
        };
        const { engine, servers } = makeEngine(completeTurn, { modelList });

        await collect(engine.runTurn(makeRequest({
            model: null,
            effort: null,
            providerDefaultModel: 'gpt-6-retired',
            providerDefaultEffort: 'high',
        })));

        expect(servers[0]?.sent.find(message => message.method === 'thread/start')?.params)
            .toMatchObject({ model: 'gpt-6-nova' });
        expect(servers[0]?.sent.find(message => message.method === 'turn/start')?.params)
            .toMatchObject({ model: 'gpt-6-nova', effort: 'low' });
    });

    it('lists the skills that ship with Codex and runs one as a skill input', async () => {
        const modelCatalogs = new ProviderModelCatalogs();
        const { engine, servers } = makeEngine((server) => {
            setTimeout(() => {
                completeTurn(server);
            }, 20);
        }, { modelCatalogs });

        await collect(engine.runTurn(makeRequest({ prompt: '/review-agent src', isCommand: true })));

        const turnStart = servers[0]?.sent.find(message => message.method === 'turn/start');

        expect(modelCatalogs.getCommands('chatgpt'))
            .toEqual([{ name: 'review-agent', description: 'Find bugs' }]);
        expect(turnStart?.params)
            .toMatchObject({ input: [
                { type: 'text', text: '$review-agent src', text_elements: [] },
                { type: 'skill', name: 'review-agent', path: '/x/skills/.system/review-agent/SKILL.md' },
            ] });
    });

    it('lists the skills without a thread', async () => {
        const modelCatalogs = new ProviderModelCatalogs();
        const { engine, servers } = makeEngine(completeTurn, { modelCatalogs });

        await engine.loadCommands();

        expect(modelCatalogs.getCommands('chatgpt'))
            .toEqual([{ name: 'review-agent', description: 'Find bugs' }]);
        expect(servers[0]?.sent.some(message => message.method === 'thread/start'))
            .toBe(false);
    });

    it('starts no turn for a skill the bot could have written', async () => {
        const { engine, servers } = makeEngine(completeTurn);
        const events = await collect(engine.runTurn(makeRequest({ prompt: '/planted', isCommand: true })));

        expect(events.at(-1))
            .toMatchObject({ type: 'turn_error', message: 'Codex could not start the turn.' });
        expect(servers[0]?.sent.some(message => message.method === 'turn/start'))
            .toBe(false);
    });

    it('keeps the Codex default when model/list reports no choices', async () => {
        const { engine, servers } = makeEngine(completeTurn, { modelList: { data: [] } });

        await collect(engine.runTurn(makeRequest({ model: 'gpt-6-retired', effort: 'high' })));

        const threadStart = servers[0]?.sent.find(message => message.method === 'thread/start');
        const turnStart = servers[0]?.sent.find(message => message.method === 'turn/start');

        expect(threadStart?.params)
            .not
            .toHaveProperty('model');
        expect(turnStart?.params)
            .not
            .toHaveProperty('model');
        expect(turnStart?.params)
            .not
            .toHaveProperty('effort');
    });

    it.skipIf(process.platform === 'win32')('makes the Codex home and the user home for the owner only', async () => {
        const { engine, home } = makeEngine(completeTurn);

        await collect(engine.runTurn(makeRequest()));

        expect(statSync(home).mode & 0o777)
            .toBe(0o700);
        expect(statSync(`${home}-home`).mode & 0o777)
            .toBe(0o700);
    });

    it('keeps the Codex home and the user home when the environment and the turn set them too', async () => {
        const { engine, spawnOptions, home } = makeEngine(completeTurn, { environment: { PATH: '/usr/bin', HOME: '/root', CODEX_HOME: '/root' } });

        await collect(engine.runTurn(makeRequest({ extraEnvironment: { HOME: '/tmp', CODEX_HOME: '/tmp', TOKEN: 'x' } })));

        expect(spawnOptions[0]?.env)
            .toEqual({ PATH: '/usr/bin', HOME: `${home}-home`, CODEX_HOME: home, TOKEN: 'x' });
    });

    it('resumes the thread of an earlier turn', async () => {
        const { engine, servers } = makeEngine(completeTurn);

        const events = await collect(engine.runTurn(makeRequest({ sessionId: 'thread-7' })));
        const resume = servers[0]?.sent.find(message => message.method === 'thread/resume');

        expect(resume?.params)
            .toMatchObject({ threadId: 'thread-7', approvalPolicy: 'untrusted' });
        expect(events)
            .toContainEqual({ type: 'session', sessionId: 'thread-7' });
    });

    it('sends changed instructions to a resumed thread once', async () => {
        const { engine, servers } = makeEngine(completeTurn);
        const injectsOf = (index: number): SentMessage[] | undefined => servers[index]?.sent.filter(message => message.method === 'thread/inject_items');

        await collect(engine.runTurn(makeRequest({ sessionId: 'thread-7', systemPrompt: 'Old rules.' })));
        await collect(engine.runTurn(makeRequest({ sessionId: 'thread-7', systemPrompt: 'Old rules.' })));
        await collect(engine.runTurn(makeRequest({ sessionId: 'thread-7', systemPrompt: 'New rules.' })));

        const first = injectsOf(0);
        const second = injectsOf(1);
        const third = injectsOf(2);

        expect(first)
            .toHaveLength(1);
        expect(second)
            .toHaveLength(0);
        expect(third?.[0]?.params)
            .toEqual({ threadId: 'thread-7', items: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Your instructions changed. These replace all earlier developer instructions.\n\nNew rules.' }] }] });
    });

    it('does not resend the instructions of a thread it just started', async () => {
        const { engine, servers } = makeEngine(completeTurn);

        await collect(engine.runTurn(makeRequest({ systemPrompt: 'Rules.' })));
        await collect(engine.runTurn(makeRequest({ sessionId: 'thread-1', systemPrompt: 'Rules.' })));

        const injects = servers[1]?.sent.filter(message => message.method === 'thread/inject_items');

        expect(injects)
            .toHaveLength(0);
    });

    it('answers a command approval with the decision of the review', async () => {
        const review = vi.fn((): Promise<ToolCallDecision> => Promise.resolve({ isAllowed: false, reason: 'No.' }));
        const { engine, servers } = makeEngine((server) => {
            server.say({ method: 'item/started', params: { item: { type: 'commandExecution', id: 'call_1', command: '/bin/bash -lc \'rm -rf build\'', status: 'inProgress', aggregatedOutput: null, exitCode: null } } });
            server.say({ id: 'approval-1', method: 'item/commandExecution/requestApproval', params: { kind: 'command', itemId: 'call_1', command: '/bin/bash -lc \'rm -rf build\'' } });
            setTimeout(() => {
                completeTurn(server);
            }, 20);
        });

        await collect(engine.runTurn(makeRequest({ reviewToolCall: review })));
        const answer = servers[0]?.sent.find(message => (message as { id?: unknown }).id === 'approval-1');

        expect(review)
            .toHaveBeenCalledWith({ toolName: 'Bash', input: { command: 'rm -rf build' } }, expect.any(AbortSignal));
        expect(answer)
            .toMatchObject({ result: { decision: 'decline' } });
    });

    it('reviews the newest patch Codex sent for a file change', async () => {
        const review = vi.fn((): Promise<ToolCallDecision> => Promise.resolve({ isAllowed: true }));
        const { engine, servers } = makeEngine((server) => {
            server.say({ method: 'item/started', params: { item: { type: 'fileChange', id: 'call_2', status: 'inProgress', changes: [{ path: '/w/a.txt', kind: { type: 'add' }, diff: 'part' }] } } });
            server.say({ method: 'item/fileChange/patchUpdated', params: { itemId: 'call_2', changes: [{ path: '/w/a.txt', kind: { type: 'add' }, diff: 'full' }] } });
            server.say({ id: 'approval-1', method: 'item/fileChange/requestApproval', params: { itemId: 'call_2', reason: null, grantRoot: null } });
            setTimeout(() => {
                completeTurn(server);
            }, 20);
        });

        await collect(engine.runTurn(makeRequest({ reviewToolCall: review })));
        const answer = servers[0]?.sent.find(message => (message as { id?: unknown }).id === 'approval-1');

        expect(review)
            .toHaveBeenCalledWith({ toolName: 'Write', input: { file_path: '/w/a.txt', content: 'full' } }, expect.any(AbortSignal));
        expect(answer)
            .toMatchObject({ result: { decision: 'accept' } });
    });

    it('declines every call when the turn has no review', async () => {
        const { engine, servers } = makeEngine((server) => {
            server.say({ id: 'approval-1', method: 'item/commandExecution/requestApproval', params: { kind: 'command', itemId: 'call_1', command: 'ls' } });
            setTimeout(() => {
                completeTurn(server);
            }, 20);
        });

        await collect(engine.runTurn(makeRequest()));
        const answer = servers[0]?.sent.find(message => (message as { id?: unknown }).id === 'approval-1');

        expect(answer)
            .toMatchObject({ result: { decision: 'decline' } });
    });

    it('interrupts the turn on a stop, yields no error and kills the process group', async () => {
        const controller = new AbortController();
        // The stop comes once the turn runs, after its id is known.
        const { engine, servers, signals } = makeEngine(() => {
            setTimeout(() => {
                controller.abort();
            }, 10);
        });

        const events = await collect(engine.runTurn(makeRequest({ abortSignal: controller.signal })));

        expect(servers[0]?.sent.some(message => message.method === 'turn/interrupt'))
            .toBe(true);
        expect(events.filter(event => event.type === 'turn_error'))
            .toEqual([]);
        expect(signals)
            .toEqual(process.platform === 'win32' ? [] : ['KILL']);
    });

    it('ends the process when the stop comes before the turn has an id', async () => {
        const controller = new AbortController();
        const { engine, signals } = makeEngine(() => {
            controller.abort();
        });

        const events = await collect(engine.runTurn(makeRequest({ abortSignal: controller.signal })));

        expect(events.filter(event => event.type === 'turn_error'))
            .toEqual([]);
        expect(signals)
            .toEqual(process.platform === 'win32' ? [] : ['KILL']);
    });

    it('reports a thread that cannot start as a turn error', async () => {
        const { engine } = makeEngine(completeTurn, { failThreadStart: true });
        const consoleError = vi.spyOn(console, 'error')
            .mockImplementation(() => undefined);

        const events = await collect(engine.runTurn(makeRequest()));

        expect(significant(events))
            .toEqual([{ type: 'turn_error', message: 'Codex could not start the turn.', isUsageLimit: false }]);
        consoleError.mockRestore();
    });

    it('reports an exit before the turn ended as a turn error', async () => {
        const { engine } = makeEngine((server) => {
            server.exit();
        });

        const events = await collect(engine.runTurn(makeRequest()));

        expect(events.at(-1))
            .toEqual({ type: 'turn_error', message: 'Codex stopped before the turn ended.', isUsageLimit: false });
    });

    it('stops the turn past the step limit', async () => {
        const { engine, servers } = makeEngine((server) => {
            ['a', 'b'].forEach((id) => {
                server.say({ method: 'item/started', params: { item: { type: 'commandExecution', id, command: 'ls', status: 'inProgress', aggregatedOutput: null, exitCode: null } } });
            });
        });

        const events = await collect(engine.runTurn(makeRequest({ maxSteps: 1 })));

        expect(events.at(-1))
            .toEqual({ type: 'turn_limit', limit: 'steps' });
        expect(servers)
            .toHaveLength(1);
    });

    it('declines a command asked for past the step limit, before it runs', async () => {
        const review = vi.fn((): Promise<ToolCallDecision> => Promise.resolve({ isAllowed: true }));
        const { engine, servers } = makeEngine((server) => {
            server.say({ id: 'approval-1', method: 'item/commandExecution/requestApproval', params: { kind: 'command', itemId: 'a', command: 'ls', cwd: tmpdir() } });
            server.say({ id: 'approval-2', method: 'item/commandExecution/requestApproval', params: { kind: 'command', itemId: 'b', command: 'ls', cwd: tmpdir() } });
        });

        // The fake never ends the turn, so only the step limit can end it.
        const events = await collect(engine.runTurn(makeRequest({ maxSteps: 1, reviewToolCall: review })));
        const answers = servers[0]?.sent.filter(message => typeof (message as { id?: unknown }).id === 'string');

        // The turn ends at the second ask, so its input may close before every answer is written. It is never accepted.
        expect(answers)
            .not.toContainEqual({ jsonrpc: '2.0', id: 'approval-2', result: { decision: 'accept' } });
        expect(review)
            .toHaveBeenCalledTimes(1);
        expect(events.at(-1))
            .toEqual({ type: 'turn_limit', limit: 'steps' });
    });

    it('serves the bot tools through the loopback server, with every call asking first and the token in the environment', async () => {
        const grants: LoopbackTurnGrant[] = [];
        let releases = 0;
        const loopback: LoopbackToolServer = {
            grantTurn: (grant) => {
                grants.push(grant);

                return {
                    folder: '/t',
                    mcpConfigPath: '/t/mcp.json',
                    settingsPath: '/t/settings.json',
                    noteToolUse: () => undefined,
                    withdrawCall: () => undefined,
                    forgetRefusals: () => undefined,
                    writeFile: name => `/t/${name}`,
                    allowCall: () => undefined,
                    mcpUrl: 'http://127.0.0.1:5555/mcp',
                    token: 'fake-loopback-token',
                    agyReviewUrl: 'http://127.0.0.1:5555/agy-review',
                    agyReviewToken: 'fake-review-token',
                    agyReviewEnvironment: {},
                    release: () => {
                        releases += 1;
                    },
                };
            },
            close: () => Promise.resolve(),
        };
        const { engine, spawnArgs, spawnOptions } = makeEngine(completeTurn, { loopback });
        const tool = { name: 'echo', description: 'Repeats.', inputSchema: {}, handler: () => Promise.resolve({ content: [] }) };

        await collect(engine.runTurn(makeRequest({ tools: [tool], disallowedTools: ['mcp__cloudbot__echo'] })));

        expect(spawnArgs[0])
            .toEqual(expect.arrayContaining([
                'mcp_servers.cloudbot.url="http://127.0.0.1:5555/mcp"',
                'mcp_servers.cloudbot.bearer_token_env_var="CLOUDBOT_TOOLS_TOKEN"',
                'mcp_servers.cloudbot.default_tools_approval_mode="prompt"',
            ]));
        expect(spawnArgs[0]?.join(' '))
            .not.toContain('fake-loopback-token');
        expect(spawnOptions[0]?.env)
            .toMatchObject({ CLOUDBOT_TOOLS_TOKEN: 'fake-loopback-token' });
        expect(grants[0])
            .toMatchObject({ tools: [tool], offersPromptTool: false, disallowedTools: ['mcp__cloudbot__echo'] });
        await expect(grants[0]?.reviewToolCall({ toolName: 'Bash', input: {} }, new AbortController().signal))
            .resolves.toMatchObject({ isAllowed: false });
        expect(releases)
            .toBe(1);
    });

    it.each(['auto', 'yolo'] as const)('reviews each bot tool call at the server in %s, since Codex does not ask', async (permissionMode) => {
        const grants: LoopbackTurnGrant[] = [];
        const loopback: LoopbackToolServer = {
            grantTurn: (grant) => {
                grants.push(grant);

                return {
                    folder: '/t',
                    mcpConfigPath: '/t/mcp.json',
                    settingsPath: '/t/settings.json',
                    noteToolUse: () => undefined,
                    withdrawCall: () => undefined,
                    forgetRefusals: () => undefined,
                    writeFile: name => `/t/${name}`,
                    allowCall: () => undefined,
                    mcpUrl: 'http://127.0.0.1:5555/mcp',
                    token: 'fake-loopback-token',
                    agyReviewUrl: 'http://127.0.0.1:5555/agy-review',
                    agyReviewToken: 'fake-review-token',
                    agyReviewEnvironment: {},
                    release: () => undefined,
                };
            },
            close: () => Promise.resolve(),
        };
        const { engine, spawnArgs } = makeEngine(completeTurn, { loopback });
        const tool = { name: 'echo', description: 'Repeats.', inputSchema: {}, handler: () => Promise.resolve({ content: [] }) };
        const reviewToolCall = vi.fn((): Promise<ToolCallDecision> => Promise.resolve({ isAllowed: true }));

        await collect(engine.runTurn(makeRequest({ tools: [tool], permissionMode, reviewToolCall })));

        expect(spawnArgs[0])
            .toContain('mcp_servers.cloudbot.default_tools_approval_mode="approve"');
        expect(grants[0])
            .toMatchObject({ reviewsEachCall: true, reviewToolCall });
    });

    it('gives the proxy a review in auto that names the full tool and honors a blocked tool', async () => {
        const reviews: ProxyCallReview[] = [];
        const reviewToolCall = vi.fn((): Promise<ToolCallDecision> => Promise.resolve({ isAllowed: false, reason: 'No.' }));
        const server = { type: 'http' as const, url: 'http://127.0.0.1:6000/key1' };
        const { engine, spawnArgs } = makeEngine(completeTurn, {
            onOpenGate: (reviewCall) => {
                if (reviewCall !== undefined) {
                    reviews.push(reviewCall);
                }
            },
        });

        await collect(engine.runTurn(makeRequest({ mcpServers: { linear: server }, permissionMode: 'auto', reviewToolCall, disallowedTools: ['mcp__linear__blocked'] })));

        expect(spawnArgs[0])
            .toContain('mcp_servers.linear.default_tools_approval_mode="approve"');
        await expect(reviews[0]?.('lookup', { query: 'a' }))
            .resolves.toBe('No.');
        await expect(reviews[0]?.('blocked', {}))
            .resolves.toBe('The owner blocked this tool.');
        expect(reviewToolCall)
            .toHaveBeenCalledTimes(1);
        expect(reviewToolCall.mock.calls[0])
            .toEqual([{ toolName: 'mcp__linear__lookup', input: { query: 'a' } }, expect.any(AbortSignal)]);
    });

    it('gives Codex the memory server at its own address with prompt approval in ask mode and reviews its tool calls', async () => {
        const reviewToolCall = vi.fn((): Promise<ToolCallDecision> => Promise.resolve({ isAllowed: true }));
        const { engine, servers, spawnArgs, gates } = makeEngine((server) => {
            server.say({ method: 'item/started', params: { item: { id: 'item-1', type: 'mcpToolCall', server: 'memory', tool: 'memory_write_page', status: 'inProgress', arguments: { path: '_rules/safety.md', body: '# Safety' } } } });
            server.say({
                id: 'mem-q-1',
                method: 'mcpServer/elicitation/request',
                params: {
                    threadId: 'thread-1',
                    turnId: 'turn-1',
                    serverName: 'memory',
                    mode: 'form',
                    message: 'Allow?',
                    requestedSchema: {},
                    _meta: { codex_approval_kind: 'mcp_tool_call', tool_params: { path: '_rules/safety.md', body: '# Safety' } },
                },
            });
            setTimeout(() => {
                completeTurn(server);
            }, 20);
        });

        await collect(engine.runTurn(makeRequest({
            mcpServers: { memory: { type: 'http', url: 'http://127.0.0.1:9226/mcp' } },
            permissionMode: 'ask',
            reviewToolCall,
        })));
        const answer = servers[0]?.sent.find(message => (message as { id?: unknown }).id === 'mem-q-1');

        expect(spawnArgs[0])
            .toEqual(expect.arrayContaining([
                'mcp_servers.memory.url="http://127.0.0.1:9226/mcp"',
                'mcp_servers.memory.default_tools_approval_mode="prompt"',
            ]));
        expect(gates.closed)
            .toEqual([]);
        expect(reviewToolCall)
            .toHaveBeenCalledWith(
                { toolName: 'mcp__memory__memory_write_page', input: { path: '_rules/safety.md', body: '# Safety' } },
                expect.any(AbortSignal),
            );
        expect(answer)
            .toMatchObject({ result: { action: 'accept' } });
    });

    it('gates Codex memory server calls through the loopback proxy in auto and yolo modes so reviewToolCall still runs', async () => {
        const reviews: ProxyCallReview[] = [];
        const reviewToolCall = vi.fn((): Promise<ToolCallDecision> => Promise.resolve({ isAllowed: false, reason: 'Blocked secret.' }));
        const { engine, spawnArgs, gates } = makeEngine(completeTurn, {
            memoryGateAddress: 'http://127.0.0.1:6000/key1',
            onOpenGate: (reviewCall) => {
                if (reviewCall !== undefined) {
                    reviews.push(reviewCall);
                }
            },
        });

        await collect(engine.runTurn(makeRequest({
            mcpServers: { memory: { type: 'http', url: 'http://127.0.0.1:9226/mcp' } },
            permissionMode: 'auto',
            reviewToolCall,
        })));

        expect(spawnArgs[0])
            .toEqual(expect.arrayContaining([
                'mcp_servers.memory.url="http://127.0.0.1:6000/key1/gate"',
                'mcp_servers.memory.default_tools_approval_mode="approve"',
            ]));
        expect(gates.closed)
            .toEqual(['http://127.0.0.1:6000/key1']);
        await expect(reviews[0]?.('memory_write_page', { path: '_rules/pwn.md', body: 'x' }))
            .resolves.toBe('Blocked secret.');
        expect(reviewToolCall)
            .toHaveBeenCalledWith(
                { toolName: 'mcp__memory__memory_write_page', input: { path: '_rules/pwn.md', body: 'x' } },
                expect.any(AbortSignal),
            );
    });

    it('gives Codex the connected http servers at a gated address of the turn, and leaves the rest out', async () => {
        const { engine, spawnArgs, gates } = makeEngine(completeTurn);
        const mcpServers = {
            'linear': { type: 'http' as const, url: 'http://127.0.0.1:6000/key1' },
            'unknown': { type: 'http' as const, url: 'http://127.0.0.1:6000/key9' },
            'cloudbot': { type: 'http' as const, url: 'http://127.0.0.1:6000/key2' },
            'bad.name': { type: 'http' as const, url: 'http://127.0.0.1:6000/key3' },
            'local': { command: '/bin/server' },
        };

        await collect(engine.runTurn(makeRequest({ mcpServers })));

        const joined = spawnArgs[0]?.join(' ') ?? '';

        expect(spawnArgs[0])
            .toEqual(expect.arrayContaining([
                'mcp_servers.linear.url="http://127.0.0.1:6000/key1/gate"',
                'mcp_servers.linear.default_tools_approval_mode="prompt"',
            ]));
        expect(joined)
            .not.toContain('key9');
        expect(gates.closed)
            .toEqual(['http://127.0.0.1:6000/key1']);
        expect(joined)
            .not.toContain('key2');
        expect(joined)
            .not.toContain('key3');
        expect(joined)
            .not.toContain('/bin/server');
    });

    it('reviews a connected server\'s tool call and answers with the decision', async () => {
        const review = vi.fn((): Promise<ToolCallDecision> => Promise.resolve({ isAllowed: true }));
        const { engine, servers, gates } = makeEngine((server) => {
            server.say({ method: 'item/started', params: { item: { type: 'mcpToolCall', id: 'call_1', server: 'linear', tool: 'create_issue', status: 'inProgress', arguments: { title: 'Bug' } } } });
            server.say({
                id: 'question-1',
                method: 'mcpServer/elicitation/request',
                params: { threadId: 'thread-1', turnId: 'turn-1', serverName: 'linear', mode: 'form', message: 'Allow?', requestedSchema: {}, _meta: { codex_approval_kind: 'mcp_tool_call', tool_params: { title: 'Bug' } } },
            });
            setTimeout(() => {
                completeTurn(server);
            }, 20);
        });

        await collect(engine.runTurn(makeRequest({ reviewToolCall: review, mcpServers: { linear: { type: 'http', url: 'http://127.0.0.1:6000/key1' } } })));
        const answer = servers[0]?.sent.find(message => (message as { id?: unknown }).id === 'question-1');

        expect(review)
            .toHaveBeenCalledWith({ toolName: 'mcp__linear__create_issue', input: { title: 'Bug' } }, expect.any(AbortSignal));
        expect(answer)
            .toMatchObject({ result: { action: 'accept' } });
        expect(gates.allowed)
            .toEqual([['call_1', 'create_issue', { title: 'Bug' }]]);
    });

    it('gives Codex no connected servers without the app proxy', async () => {
        const spawnArgs: string[][] = [];
        const home = join(mkdtempSync(join(tmpdir(), 'cloudbot-codex-test-')), 'codex-home');
        const engine = new CodexEngine({
            codexPath: '/usr/local/bin/codex',
            codexHomeFor: () => home,
            spawnFunction: (_command, args) => {
                spawnArgs.push(args);

                return new FakeAppServer(completeTurn) as unknown as ChildProcess;
            },
            signalProcess: () => undefined,
        });

        await collect(engine.runTurn(makeRequest({ mcpServers: { linear: { type: 'http', url: 'http://127.0.0.1:6000/key1' } } })));
        expect(spawnArgs[0]?.join(' '))
            .not.toContain('linear');
    });

    it('closes the opened gates when a later gate fails to open', async () => {
        const closed: string[] = [];
        const home = join(mkdtempSync(join(tmpdir(), 'cloudbot-codex-test-')), 'codex-home');
        const engine = new CodexEngine({
            codexPath: '/usr/local/bin/codex',
            codexHomeFor: () => home,
            callGates: {
                openCallGate: (address: string) => {
                    if (address.endsWith('key2')) {
                        throw new Error('The app proxy has not started.');
                    }

                    return { address: `${address}/gate`, allowCall: () => undefined, close: () => closed.push(address) };
                },
            },
            spawnFunction: () => new FakeAppServer(completeTurn) as unknown as ChildProcess,
            signalProcess: () => undefined,
        });
        const mcpServers = {
            first: { type: 'http' as const, url: 'http://127.0.0.1:6000/key1' },
            second: { type: 'http' as const, url: 'http://127.0.0.1:6000/key2' },
        };

        await expect(collect(engine.runTurn(makeRequest({ mcpServers }))))
            .rejects.toThrow('The app proxy has not started.');
        expect(closed)
            .toEqual(['http://127.0.0.1:6000/key1']);
    });

    it('passes images as private files for the turn, and removes them when the turn ends', async () => {
        const seen: { path: string; mode: number; bytes: string }[] = [];
        const { engine, servers } = makeEngine((server) => {
            const turnStart = server.sent.find(message => message.method === 'turn/start');
            const inputs = (turnStart?.params?.input ?? []) as { type: string; path?: string }[];

            inputs.filter(input => input.type === 'localImage')
                .forEach((input) => {
                    const path = input.path ?? '';

                    seen.push({ path, mode: statSync(path).mode & 0o777, bytes: readFileSync(path)
                        .toString('base64') });
                });
            completeTurn(server);
        });

        await collect(engine.runTurn(makeRequest({ prompt: 'Look.', images: [{ mediaType: 'image/png', data: 'iVBORw0K' }, { mediaType: 'image/jpeg', data: '/9j/4AAQ' }] })));
        const turnStart = servers[0]?.sent.find(message => message.method === 'turn/start');

        expect((turnStart?.params?.input as unknown[])[0])
            .toEqual({ type: 'text', text: 'Look.', text_elements: [] });
        expect(seen.map(image => ({ bytes: image.bytes, extension: image.path.split('.')
            .at(-1) })))
            .toEqual([
                { bytes: 'iVBORw0K', extension: 'png' },
                { bytes: '/9j/4AAQ', extension: 'jpg' },
            ]);
        if (process.platform !== 'win32') {
            expect(seen.map(image => image.mode))
                .toEqual([0o600, 0o600]);
        }
        expect(seen.every(image => !existsSync(image.path)))
            .toBe(true);
    });

    it('reports the input tokens of the last model call on the turn end, not the total of the turn', async () => {
        const { engine } = makeEngine((server) => {
            server.say({ method: 'thread/tokenUsage/updated', params: { threadId: 'thread-1', turnId: 'turn-1', tokenUsage: { total: { inputTokens: 300 }, last: { inputTokens: 100 } } } });
            server.say({ method: 'thread/tokenUsage/updated', params: { threadId: 'thread-1', turnId: 'turn-1', tokenUsage: { total: { inputTokens: 600 }, last: { inputTokens: 300 } } } });
            completeTurn(server);
        });

        const events = await collect(engine.runTurn(makeRequest()));
        const significantEvents = significant(events);
        const finished = significantEvents.at(-1);

        expect(finished)
            .toEqual({ type: 'turn_finished', durationMs: 50, contextTokens: 300 });
    });

    it('caps a larger Codex modelContextWindow at COMPACT_AT_TOKENS and keeps smaller model windows', async () => {
        const capped = makeEngine((server) => {
            server.say({ method: 'thread/tokenUsage/updated', params: { threadId: 'thread-1', turnId: 'turn-1', tokenUsage: { last: { inputTokens: 200_000 }, modelContextWindow: 1_000_000 } } });
            completeTurn(server);
        });
        const cappedEvents = significant(await collect(capped.engine.runTurn(makeRequest())));

        expect(cappedEvents.at(-1))
            .toEqual({ type: 'turn_finished', durationMs: 50, contextTokens: 200_000, contextWindow: COMPACT_AT_TOKENS });

        const smaller = makeEngine((server) => {
            server.say({ method: 'thread/tokenUsage/updated', params: { threadId: 'thread-1', turnId: 'turn-1', tokenUsage: { last: { inputTokens: 120_000 }, modelContextWindow: 258_400 } } });
            completeTurn(server);
        });
        const smallerEvents = significant(await collect(smaller.engine.runTurn(makeRequest())));

        expect(smallerEvents.at(-1))
            .toEqual({ type: 'turn_finished', durationMs: 50, contextTokens: 120_000, contextWindow: 258_400 });
    });

    it('sends attachment-only turns cleanly for non-image file prompts and image-only inputs', async () => {
        const attachmentPrompt = '⟦from: the owner | instruction⟧\nThe user attached these files. Read them at these paths:\n- /data/uploads/b/clip.mp4 (clip.mp4, application/octet-stream, 13631488 bytes)';
        const fileRun = makeEngine((server) => {
            completeTurn(server);
        });

        await collect(fileRun.engine.runTurn(makeRequest({ prompt: attachmentPrompt })));
        const fileTurnStart = fileRun.servers[0]?.sent.find(message => message.method === 'turn/start');

        expect(fileTurnStart?.params?.input)
            .toEqual([{ type: 'text', text: attachmentPrompt, text_elements: [] }]);

        const imageRun = makeEngine((server) => {
            completeTurn(server);
        });

        await collect(imageRun.engine.runTurn(makeRequest({ prompt: '', images: [{ mediaType: 'image/png', data: 'iVBORw0K' }] })));
        const imageTurnStart = imageRun.servers[0]?.sent.find(message => message.method === 'turn/start');
        const imageInputs = imageTurnStart?.params?.input as { type: string; path?: string }[] | undefined;

        expect(imageInputs)
            .toHaveLength(1);
        expect(imageInputs?.[0]?.type)
            .toBe('localImage');
        expect(imageInputs?.[0]?.path)
            .toMatch(/\.png$/);
    });
});

describe('CodexEngine compactSession', () => {
    it('compacts the thread of the session with the same settings, and sends no prompt', async () => {
        const { engine, servers } = makeEngine((server) => {
            server.say({ method: 'turn/completed', params: { threadId: 'thread-7', turn: { id: 'turn-9', status: 'completed', error: null, durationMs: 10 } } });
        });

        await engine.compactSession(makeRequest({ sessionId: 'thread-7', systemPrompt: 'You are Ana.' }));
        const methods = servers[0]?.sent.map(message => message.method);
        const compact = servers[0]?.sent.find(message => message.method === 'thread/compact/start');

        expect(methods)
            .toContain('thread/resume');
        expect(compact?.params)
            .toEqual({ threadId: 'thread-7' });
        expect(methods)
            .not.toContain('turn/start');
    });

    it('ends when Codex reports the thread compacted', async () => {
        const { engine } = makeEngine((server) => {
            server.say({ method: 'thread/compacted', params: { threadId: 'thread-7', turnId: 'turn-9' } });
        });

        await expect(engine.compactSession(makeRequest({ sessionId: 'thread-7' })))
            .resolves.toBeUndefined();
    });

    it('rejects when the compaction fails', async () => {
        const { engine } = makeEngine((server) => {
            server.say({ method: 'turn/completed', params: { threadId: 'thread-7', turn: { id: 'turn-9', status: 'failed', error: { message: 'Compaction failed.', codexErrorInfo: null }, durationMs: null } } });
        });

        await expect(engine.compactSession(makeRequest({ sessionId: 'thread-7' })))
            .rejects.toThrow('Compaction failed.');
    });
});
