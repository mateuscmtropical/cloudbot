import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import { AcpEngine, toReviewedCall } from './AcpEngine.ts';
import { COMPACT_AT_TOKENS } from './compactionLimits.ts';
import { ProviderModelCatalogs } from '../providers/ProviderModelCatalogs.ts';
import type { ProviderId } from '../providers/providerIds.ts';
import type { AgentEvent } from './AgentEvent.ts';
import type { ToolCallDecision, TurnInbox, TurnRequest } from './AgentRunner.ts';

interface SentMessage {
    id?: number;
    method?: string;
    params?: Record<string, unknown>;
    result?: Record<string, unknown>;
    error?: { code?: number };
}

interface FakeOptions {
    capabilities?: Record<string, unknown>;
    failAuthenticate?: boolean;
    failNewSession?: string;
    sessionResult?: Record<string, unknown>;
    modelCatalogs?: ProviderModelCatalogs;
    provider?: ProviderId;
    // Answers a request that the stand-in does not know.
    onRequest?: (agent: FakeAcpAgent, message: SentMessage) => void;
    onPrompt?: (agent: FakeAcpAgent, promptId: number) => void;
    // Runs after the answer to session/new.
    onNewSession?: (agent: FakeAcpAgent) => void;
}

// A stand-in for an ACP agent such as `gemini --experimental-acp`. It answers the setup calls, then plays the prompt.
class FakeAcpAgent extends EventEmitter {
    readonly stdin = new PassThrough();
    readonly stdout = new PassThrough();
    readonly stderr = new PassThrough();
    readonly sent: SentMessage[] = [];
    pid = 4343;
    private readonly options: FakeOptions;

    constructor(options: FakeOptions) {
        super();
        this.options = options;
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
        this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message as object })}\n`);
    }

    update(update: Record<string, unknown>): void {
        this.say({ method: 'session/update', params: { sessionId: 'session-1', update } });
    }

    // The text of each prompt so far.
    promptTexts(): string[] {
        return this.sent.filter(message => message.method === 'session/prompt')
            .map(message => (message.params?.prompt as { text: string }[])[0]?.text ?? '');
    }

    exit(): void {
        if (!this.stdout.writableEnded) {
            this.stdout.end();
            this.emit('exit', 0);
        }
    }

    // Waits for the client to answer a request the agent sent.
    answerTo(id: number): Promise<SentMessage> {
        return vi.waitFor(() => {
            const found = this.sent.find(message => message.id === id && message.method === undefined);

            if (found === undefined) {
                throw new Error('not answered yet');
            }

            return found;
        });
    }

    private receive(message: SentMessage): void {
        this.sent.push(message);

        if (message.method === 'initialize') {
            this.say({ id: message.id, result: { protocolVersion: 1, agentCapabilities: this.options.capabilities ?? { mcpCapabilities: { http: true } } } });
        }

        if (message.method === 'authenticate') {
            this.say(this.options.failAuthenticate === true ? { id: message.id, error: { code: -32000, message: 'Authentication required' } } : { id: message.id, result: {} });
        }

        if (message.method === 'session/new') {
            if (this.options.failNewSession !== undefined) {
                this.say({ id: message.id, error: { code: -32000, message: this.options.failNewSession } });

                return;
            }

            this.say({ id: message.id, result: this.options.sessionResult ?? { sessionId: 'session-1' } });
            this.options.onNewSession?.(this);
        }

        if (message.method === 'session/set_mode') {
            this.say({ id: message.id, result: {} });
        }

        if (message.method === 'session/set_config_option' || message.method === 'session/set_model') {
            this.say({ id: message.id, result: {} });
        }

        if (message.method === 'session/load') {
            this.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old reply' } });
            this.say({ id: message.id, result: {} });
        }

        if (message.method === '_session/steering' || message.method === 'logout') {
            this.options.onRequest?.(this, message);
        }

        if (message.method === 'session/prompt' && message.id !== undefined) {
            const promptId = message.id;

            if (this.options.onPrompt === undefined) {
                this.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hi' } });
                this.say({ id: promptId, result: { stopReason: 'end_turn' } });

                return;
            }

            this.options.onPrompt(this, promptId);
        }
    }
}

function makeEngine(options: FakeOptions = {}, authMethodId?: string, askModeId?: string, headlessAuth = false, runModeIds?: { auto: string; yolo: string }, commandOptions: { workModeId?: string; answersCommandsEarly?: boolean; compactAtTokens?: number } = {}): { engine: AcpEngine; agents: FakeAcpAgent[] } {
    const agents: FakeAcpAgent[] = [];
    const home = join(mkdtempSync(join(tmpdir(), 'cloudbot-acp-test-')), 'home');
    const engine = new AcpEngine({
        label: 'Gemini',
        command: '/usr/local/bin/gemini',
        args: ['--experimental-acp'],
        homeFor: () => home,
        modelCatalogs: options.modelCatalogs,
        provider: options.provider,
        authMethodId,
        headlessAuth,
        askModeId,
        runModeIds,
        ...commandOptions,
        spawnFunction: () => {
            const agent = new FakeAcpAgent(options);

            agents.push(agent);

            return agent as unknown as ChildProcess;
        },
        // A signal ends the stand-in as it ends a real agent.
        signalProcess: (child) => {
            (child as unknown as FakeAcpAgent).exit();
        },
    });

    return { engine, agents };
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

function askPermission(agent: FakeAcpAgent, id: number, toolCall: Record<string, unknown>): void {
    agent.say({
        id,
        method: 'session/request_permission',
        params: {
            sessionId: 'session-1',
            toolCall,
            options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'always', name: 'Always', kind: 'allow_always' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }],
        },
    });
}

describe('AcpEngine', () => {
    it('logs out over ACP without authentication or a session', async () => {
        const { engine, agents } = makeEngine({
            capabilities: { auth: { logout: {} } },
            onRequest: (agent, message) => {
                agent.say({ id: message.id, result: {} });
            },
        });

        await engine.signOut();

        expect(agents[0]?.sent.map(message => message.method))
            .toEqual(['initialize', 'logout']);
    });

    it('never sends logout without the ACP capability', async () => {
        const { engine, agents } = makeEngine();

        await expect(engine.signOut())
            .rejects
            .toThrow();
        expect(agents[0]?.sent.map(message => message.method))
            .toEqual(['initialize']);
    });

    it('refuses a failed ACP logout without exposing CLI output', async () => {
        const { engine } = makeEngine({
            capabilities: { auth: { logout: {} } },
            onRequest: (agent, message) => {
                agent.say({ id: message.id, error: { message: 'private' } });
            },
        });

        await expect(engine.signOut())
            .rejects
            .toThrow('The CLI did not confirm logout.');
    });

    it('sets an advertised model and effort before the first prompt and caches the catalog', async () => {
        const modelCatalogs = new ProviderModelCatalogs();
        const sessionResult = {
            sessionId: 'session-1',
            configOptions: [
                { id: 'model', category: 'model', name: 'Model', type: 'select', currentValue: 'opencode/big-pickle', options: [
                    { id: 'opencode/big-pickle', name: 'Big Pickle' },
                    { id: 'opencode/deepseek-v4.1-flash-free', name: 'DeepSeek V4.1 Flash Free' },
                ] },
                { id: 'thinking', category: 'effort', name: 'Thinking', type: 'select', currentValue: 'medium', options: [
                    { id: 'low', name: 'Low' },
                    { id: 'medium', name: 'Medium' },
                ] },
            ],
        };
        const { engine, agents } = makeEngine({ sessionResult, modelCatalogs, provider: 'opencode' });

        await collect(engine.runTurn(makeRequest({ model: 'opencode/deepseek-v4.1-flash-free', effort: 'low' })));

        const methods = agents[0]?.sent.filter(message => message.method !== undefined && message.id !== undefined)
            .map(message => message.method);

        expect(methods)
            .toEqual(['initialize', 'session/new', 'session/set_config_option', 'session/set_config_option', 'session/prompt']);
        expect(agents[0]?.sent.filter(message => message.method === 'session/set_config_option')
            .map(message => message.params))
            .toEqual([
                { sessionId: 'session-1', configId: 'model', value: 'opencode/deepseek-v4.1-flash-free' },
                { sessionId: 'session-1', configId: 'thinking', value: 'low' },
            ]);
        expect(modelCatalogs.get('opencode'))
            .toMatchObject({ defaultModel: 'opencode/big-pickle' });
    });

    it('restores the cached provider default when a saved choice is cleared', async () => {
        const modelCatalogs = new ProviderModelCatalogs();

        modelCatalogs.set('opencode', {
            models: [
                { id: 'opencode/big-pickle', label: 'Big Pickle', efforts: ['low', 'medium'] },
                { id: 'opencode/deepseek-v4.1-flash-free', label: 'DeepSeek', efforts: ['low', 'medium'] },
            ],
            defaultModel: 'opencode/big-pickle',
            defaultEffort: 'medium',
            currentModel: 'opencode/deepseek-v4.1-flash-free',
            currentEffort: 'low',
            modelConfigId: 'model',
            effortConfigId: 'thinking',
        });
        const { engine, agents } = makeEngine({
            sessionResult: {
                sessionId: 'session-1',
                configOptions: [
                    { id: 'model', category: 'model', name: 'Model', type: 'select', currentValue: 'opencode/deepseek-v4.1-flash-free', options: [
                        { id: 'opencode/big-pickle', name: 'Big Pickle' },
                        { id: 'opencode/deepseek-v4.1-flash-free', name: 'DeepSeek' },
                    ] },
                    { id: 'thinking', category: 'effort', name: 'Thinking', type: 'select', currentValue: 'low', options: [
                        { id: 'low', name: 'Low' },
                        { id: 'medium', name: 'Medium' },
                    ] },
                ],
            },
            modelCatalogs,
            provider: 'opencode',
        });

        await collect(engine.runTurn(makeRequest({
            model: null,
            effort: null,
            providerDefaultModel: 'opencode/big-pickle',
            providerDefaultEffort: 'medium',
        })));

        expect(agents[0]?.sent.filter(message => message.method === 'session/set_config_option')
            .map(message => message.params))
            .toEqual([
                { sessionId: 'session-1', configId: 'model', value: 'opencode/big-pickle' },
                { sessionId: 'session-1', configId: 'thinking', value: 'medium' },
            ]);
    });

    it('uses current ACP defaults when saved provider defaults are no longer offered', async () => {
        const modelCatalogs = new ProviderModelCatalogs();

        modelCatalogs.set('opencode', {
            models: [{ id: 'opencode/retired', label: 'Retired', efforts: ['high'] }],
            defaultModel: 'opencode/retired',
            defaultEffort: 'high',
        });
        const { engine, agents } = makeEngine({
            sessionResult: {
                sessionId: 'session-1',
                configOptions: [
                    { id: 'model', category: 'model', name: 'Model', type: 'select', currentValue: 'opencode/current', options: [
                        { id: 'opencode/current', name: 'Current' },
                    ] },
                    { id: 'thinking', category: 'effort', name: 'Thinking', type: 'select', currentValue: 'low', options: [
                        { id: 'low', name: 'Low' },
                    ] },
                ],
            },
            modelCatalogs,
            provider: 'opencode',
        });

        await collect(engine.runTurn(makeRequest({
            model: null,
            effort: null,
            providerDefaultModel: 'opencode/retired',
            providerDefaultEffort: 'high',
        })));

        expect(agents[0]?.sent.filter(message => message.method === 'session/set_config_option'))
            .toEqual([]);
        expect(modelCatalogs.get('opencode'))
            .toMatchObject({ defaultModel: 'opencode/current', defaultEffort: 'low' });
    });

    it('applies a saved ACP model when a resumed session omits its current options', async () => {
        const modelCatalogs = new ProviderModelCatalogs();

        modelCatalogs.set('opencode', {
            models: [{ id: 'opencode/model-x', label: 'Model X', efforts: [] }],
            defaultModel: 'opencode/model-x',
            defaultEffort: null,
            currentModel: 'opencode/model-x',
            modelConfigId: 'model',
        });
        const { engine, agents } = makeEngine({
            capabilities: { loadSession: true },
            modelCatalogs,
            provider: 'opencode',
        });

        await collect(engine.runTurn(makeRequest({ sessionId: 'session-old', model: 'opencode/model-x' })));

        expect(agents[0]?.sent.find(message => message.method === 'session/set_config_option')?.params)
            .toEqual({ sessionId: 'session-old', configId: 'model', value: 'opencode/model-x' });
    });

    it('streams the reply and offers no file system or terminal', async () => {
        const { engine, agents } = makeEngine();

        const events = await collect(engine.runTurn(makeRequest()));
        const initialize = agents[0]?.sent.find(message => message.method === 'initialize');

        expect(events)
            .toEqual([{ type: 'session', sessionId: 'session-1' }, { type: 'text_delta', text: 'Hi' }, { type: 'text', text: 'Hi' }, { type: 'turn_finished' }]);
        expect(initialize?.params?.clientCapabilities)
            .toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    });

    it('sends each permission question to the review and answers with a single use option', async () => {
        const reviewToolCall = vi.fn((call: { toolName: string }): Promise<ToolCallDecision> => Promise.resolve(call.toolName === 'Bash' ? { isAllowed: true } : { isAllowed: false, reason: 'no' }));
        const answers: SentMessage[] = [];
        const { engine } = makeEngine({
            onPrompt: (agent, promptId) => {
                askPermission(agent, 900, { toolCallId: 't1', kind: 'execute', title: 'ls', rawInput: { command: 'ls -la' } });
                askPermission(agent, 901, { toolCallId: 't2', kind: 'fetch', title: 'https://example.com', rawInput: { url: 'https://example.com' } });
                void Promise.all([agent.answerTo(900), agent.answerTo(901)])
                    .then((found) => {
                        answers.push(...found);
                        agent.say({ id: promptId, result: { stopReason: 'end_turn' } });
                    });
            },
        });

        await collect(engine.runTurn(makeRequest({ reviewToolCall })));

        expect(reviewToolCall.mock.calls.map(call => call[0]))
            .toEqual([{ toolName: 'Bash', input: { command: 'ls -la' } }, { toolName: 'WebFetch', input: { url: 'https://example.com' } }]);
        expect(answers.map(answer => answer.result))
            .toEqual([{ outcome: { outcome: 'selected', optionId: 'yes' } }, { outcome: { outcome: 'selected', optionId: 'no' } }]);
    });

    it('allows the permission question of a CloudBot tool without a review, and reviews other tools', async () => {
        const reviewToolCall = vi.fn((): Promise<ToolCallDecision> => Promise.resolve({ isAllowed: false, reason: 'no' }));
        const answers: SentMessage[] = [];
        const tools = [{ name: 'provider_connect', description: '', inputSchema: {}, handler: (): Promise<{ content: unknown[] }> => Promise.resolve({ content: [] }) }];
        const { engine } = makeEngine({
            onPrompt: (agent, promptId) => {
                askPermission(agent, 905, { toolCallId: 't1', kind: 'other', title: 'cloudbot_provider_connect', rawInput: {} });
                askPermission(agent, 906, { toolCallId: 't2', kind: 'other', title: 'mcp_cloudbot_provider_connect (cloudbot MCP Server)', rawInput: {} });
                askPermission(agent, 907, { toolCallId: 't3', kind: 'other', title: 'other_server_provider_connect', rawInput: {} });
                void Promise.all([agent.answerTo(905), agent.answerTo(906), agent.answerTo(907)])
                    .then((found) => {
                        answers.push(...found);
                        agent.say({ id: promptId, result: { stopReason: 'end_turn' } });
                    });
            },
        });

        await collect(engine.runTurn(makeRequest({ reviewToolCall, tools })));

        expect(answers.map(answer => answer.result))
            .toEqual([{ outcome: { outcome: 'selected', optionId: 'yes' } }, { outcome: { outcome: 'selected', optionId: 'yes' } }, { outcome: { outcome: 'selected', optionId: 'no' } }]);
        expect(reviewToolCall)
            .toHaveBeenCalledTimes(1);
    });

    it('gives a message to an agent that takes one in the middle of a prompt, and shows its answer as a reply of its own', async () => {
        const read: string[] = [];
        const inbox: TurnInbox = {};
        let promptId = 0;

        inbox.onOpen = () => {
            void inbox.deliver?.({ text: 'second', onRead: () => {
                read.push('second');
            } });
        };

        const { engine, agents } = makeEngine({
            capabilities: { _meta: { steering: { supported: true } } },
            onPrompt: (agent, id) => {
                promptId = id;
                agent.update({ sessionUpdate: 'agent_message_chunk', messageId: 'reply-1', content: { type: 'text', text: 'First.' } });
            },
            onRequest: (agent, message) => {
                agent.say({ id: message.id, result: { outcome: 'injected' } });
                // The answer to the message comes later than the answer to the call, as with a real agent.
                setTimeout(() => {
                    agent.update({ sessionUpdate: 'agent_message_chunk', messageId: 'reply-2', content: { type: 'text', text: 'Second.' } });
                    agent.say({ id: promptId, result: { stopReason: 'end_turn' } });
                }, 10);
            },
        });
        const events = await collect(engine.runTurn(makeRequest({ inbox })));

        expect(agents[0]?.sent.find(message => message.method === '_session/steering')?.params)
            .toEqual({ sessionId: 'session-1', prompt: [{ type: 'text', text: 'second' }] });
        expect(events.filter(event => event.type === 'text'))
            .toEqual([{ type: 'text', text: 'First.' }, { type: 'text', text: 'Second.' }]);
        expect(read)
            .toEqual(['second']);
        expect(inbox.deliver)
            .toBeUndefined();
    });

    it('keeps a message unread when the owner stops the turn before the agent saw it', async () => {
        const read: string[] = [];
        const inbox: TurnInbox = {};
        const abortController = new AbortController();
        const { engine, agents } = makeEngine({
            capabilities: { _meta: { steering: { supported: true } } },
            onPrompt: (agent) => {
                agent.update({ sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'Wait', kind: 'execute', status: 'pending' });
            },
            onRequest: (agent, message) => {
                agent.say({ id: message.id, result: { outcome: 'injected' } });
            },
        });

        inbox.onOpen = () => {
            const delivered = inbox.deliver?.({ text: 'second', onRead: () => {
                read.push('second');
            } });

            void Promise.resolve(delivered)
                .then(() => {
                    const agent = agents[0];
                    const promptId = agent?.sent.find(message => message.method === 'session/prompt')?.id;

                    abortController.abort();
                    agent?.update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'failed' });
                    agent?.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Info: Operation cancelled by user' } });
                    agent?.say({ id: promptId, result: { stopReason: 'cancelled' } });
                });
        };
        await collect(engine.runTurn(makeRequest({ inbox, abortSignal: abortController.signal })));

        expect(read)
            .toEqual([]);
    });

    it('takes no message in the middle of a prompt for an agent that has no way for it', async () => {
        const inbox: TurnInbox = { onOpen: vi.fn() };
        const { engine } = makeEngine();

        await collect(engine.runTurn(makeRequest({ inbox })));

        expect(inbox.onOpen).not.toHaveBeenCalled();
        expect(inbox.deliver)
            .toBeUndefined();
    });

    it('refuses a client method it does not offer', async () => {
        let answer: SentMessage | undefined;
        const { engine } = makeEngine({
            onPrompt: (agent, promptId) => {
                agent.say({ id: 902, method: 'fs/read_text_file', params: { sessionId: 'session-1', path: '/etc/passwd' } });
                void agent.answerTo(902)
                    .then((found) => {
                        answer = found;
                        agent.say({ id: promptId, result: { stopReason: 'end_turn' } });
                    });
            },
        });

        await collect(engine.runTurn(makeRequest()));

        expect(answer?.error?.code)
            .toBe(-32601);
    });

    it('loads an earlier session and drops the replayed history', async () => {
        const { engine, agents } = makeEngine({ capabilities: { loadSession: true } });

        const events = await collect(engine.runTurn(makeRequest({ sessionId: 'session-1' })));

        expect(agents[0]?.sent.some(message => message.method === 'session/new'))
            .toBe(false);
        expect(events)
            .toEqual([{ type: 'session', sessionId: 'session-1' }, { type: 'text_delta', text: 'Hi' }, { type: 'text', text: 'Hi' }, { type: 'turn_finished' }]);
    });

    it('refuses calls over the step limit and stops the turn', async () => {
        const reviewToolCall = vi.fn((): Promise<ToolCallDecision> => Promise.resolve({ isAllowed: true }));
        const answers: SentMessage[] = [];
        const { engine } = makeEngine({
            onPrompt: (agent, promptId) => {
                askPermission(agent, 903, { toolCallId: 't1', kind: 'read', locations: [{ path: '/work/a' }] });
                askPermission(agent, 904, { toolCallId: 't2', kind: 'read', locations: [{ path: '/work/b' }] });
                void Promise.all([agent.answerTo(903), agent.answerTo(904)])
                    .then((found) => {
                        answers.push(...found);
                        agent.say({ id: promptId, result: { stopReason: 'cancelled' } });
                    });
            },
        });

        const events = await collect(engine.runTurn(makeRequest({ reviewToolCall, maxSteps: 1 })));

        expect(reviewToolCall)
            .toHaveBeenCalledOnce();
        expect(answers[1]?.result)
            .toEqual({ outcome: { outcome: 'selected', optionId: 'no' } });
        expect(events)
            .toContainEqual({ type: 'turn_limit', limit: 'steps' });
    });

    it('asks the owner to connect the provider when the agent is not signed in', async () => {
        const { engine } = makeEngine({ failNewSession: 'Authentication required' });

        const events = await collect(engine.runTurn(makeRequest()));

        expect(events)
            .toEqual([{ type: 'turn_error', message: 'Gemini is not signed in. Ask me to connect Gemini.', isUsageLimit: false }]);
    });

    it('authenticates with the cached sign-in before the session when the agent needs it', async () => {
        const { engine, agents } = makeEngine({}, 'cached_token', undefined, true);

        await collect(engine.runTurn(makeRequest()));

        expect(agents[0]?.sent.map(message => message.method))
            .toEqual(['initialize', 'authenticate', 'session/new', 'session/prompt']);
        expect(agents[0]?.sent.find(message => message.method === 'authenticate')?.params)
            .toEqual({ methodId: 'cached_token', _meta: { headless: true } });
    });

    it('switches the session to the mode that asks before each tool, before the prompt', async () => {
        const { engine, agents } = makeEngine({}, undefined, 'ask');

        await collect(engine.runTurn(makeRequest()));
        const setMode = agents[0]?.sent.find(message => message.method === 'session/set_mode');

        expect(agents[0]?.sent.map(message => message.method))
            .toEqual(['initialize', 'session/new', 'session/set_mode', 'session/prompt']);
        expect(setMode?.params)
            .toEqual({ sessionId: 'session-1', modeId: 'ask' });
    });

    it('uses the asking mode the agent lists when it renamed the configured one', async () => {
        const sessionResult = { sessionId: 'session-1', modes: { currentModeId: 'manual', availableModes: [{ id: 'manual' }, { id: 'yolo' }, { id: 'auto' }] } };
        const { engine, agents } = makeEngine({ sessionResult }, undefined, 'default');

        await collect(engine.runTurn(makeRequest()));
        const setMode = agents[0]?.sent.find(message => message.method === 'session/set_mode');

        expect(setMode?.params)
            .toEqual({ sessionId: 'session-1', modeId: 'manual' });
    });

    it('never picks a listed mode that approves calls by itself', async () => {
        const sessionResult = { sessionId: 'session-1', modes: { currentModeId: 'yolo', availableModes: [{ id: 'yolo' }, { id: 'auto' }] } };
        const { engine, agents } = makeEngine({ sessionResult }, undefined, 'default');

        await collect(engine.runTurn(makeRequest()));
        const setMode = agents[0]?.sent.find(message => message.method === 'session/set_mode');

        expect(setMode?.params)
            .toEqual({ sessionId: 'session-1', modeId: 'default' });
    });

    it('tells whether the sign-in works without sending a prompt', async () => {
        const signedIn = makeEngine({}, 'cursor_login');
        const signedOut = makeEngine({ failAuthenticate: true }, 'cursor_login');
        const broken = makeEngine({ failNewSession: 'disk full' });

        expect(await signedIn.engine.isSignedIn('bot-1', tmpdir()))
            .toBe(true);
        expect(signedIn.agents[0]?.sent.some(message => message.method === 'session/prompt'))
            .toBe(false);
        expect(await signedOut.engine.isSignedIn('bot-1', tmpdir()))
            .toBe(false);
        expect(await broken.engine.isSignedIn('bot-1', tmpdir()))
            .toBeUndefined();
    });

    it('reviews a question that carries only the call id as the call its update described', async () => {
        const reviewToolCall = vi.fn((): Promise<ToolCallDecision> => Promise.resolve({ isAllowed: false, reason: 'no' }));
        const { engine } = makeEngine({
            onPrompt: (agent, promptId) => {
                agent.say({ method: 'session/update', params: { sessionId: 'session-1', update: { sessionUpdate: 'tool_call', toolCallId: 't3', kind: 'execute', title: 'Remove', rawInput: { command: 'rm x' } } } });
                askPermission(agent, 903, { toolCallId: 't3', kind: null, rawInput: { description: 'x' } });
                askPermission(agent, 904, { toolCallId: 't4', rawInput: { command: 'ls' } });
                void Promise.all([agent.answerTo(903), agent.answerTo(904)])
                    .then(() => {
                        agent.say({ id: promptId, result: { stopReason: 'end_turn' } });
                    });
            },
        });

        await collect(engine.runTurn(makeRequest({ reviewToolCall })));

        expect(reviewToolCall.mock.calls.map(call => (call as unknown[])[0]))
            .toEqual([{ toolName: 'Bash', input: { command: 'rm x' } }, { toolName: 'Bash', input: { command: 'ls' } }]);
    });

    it('reviews a Kimi style question by its title and the command it shows', async () => {
        const reviewToolCall = vi.fn((): Promise<ToolCallDecision> => Promise.resolve({ isAllowed: false, reason: 'no' }));
        const { engine } = makeEngine({
            onPrompt: (agent, promptId) => {
                askPermission(agent, 905, { toolCallId: '0:c1', title: 'Bash', content: [{ type: 'content', content: { type: 'text', text: 'Requesting approval to Running: touch /tmp/x' } }] });
                void agent.answerTo(905)
                    .then(() => {
                        agent.say({ id: promptId, result: { stopReason: 'end_turn' } });
                    });
            },
        });

        await collect(engine.runTurn(makeRequest({ reviewToolCall })));

        expect(reviewToolCall.mock.calls.map(call => (call as unknown[])[0]))
            .toEqual([{ toolName: 'Bash', input: { command: 'Requesting approval to Running: touch /tmp/x' } }]);
    });

    it.each([['auto', 'autoEdit'], ['yolo', 'yolo']] as const)('switches to the session mode of the %s choice', async (permissionMode, modeId) => {
        const sessionResult = { sessionId: 'session-1', modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'autoEdit' }, { id: 'yolo' }] } };
        const { engine, agents } = makeEngine({ sessionResult }, undefined, 'default', false, { auto: 'autoEdit', yolo: 'yolo' });

        await collect(engine.runTurn(makeRequest({ permissionMode })));

        const setMode = agents[0]?.sent.find(message => message.method === 'session/set_mode');

        expect(setMode?.params)
            .toEqual({ sessionId: 'session-1', modeId });
    });

    it('runs a turn in a self-approving start mode when the owner chose it', async () => {
        const { engine, agents } = makeEngine({ sessionResult: { sessionId: 'session-1', modes: { currentModeId: 'yolo', availableModes: [] } } });

        await collect(engine.runTurn(makeRequest({ permissionMode: 'yolo' })));

        expect(agents[0]?.sent.some(message => message.method === 'session/prompt'))
            .toBe(true);
    });

    it('stops a turn when the session starts in a mode that approves calls by itself', async () => {
        const { engine, agents } = makeEngine({ sessionResult: { sessionId: 'session-1', modes: { currentModeId: 'yolo', availableModes: [] } } });
        const events = await collect(engine.runTurn(makeRequest()));

        expect(events.at(-1))
            .toMatchObject({ type: 'turn_error', message: 'Gemini started in a mode that runs tools without asking, so the turn was stopped.' });
        expect(agents[0]?.sent.some(message => message.method === 'session/prompt'))
            .toBe(false);
    });

    it('keeps the slash commands the agent lists, and puts nothing in front of a command', async () => {
        const modelCatalogs = new ProviderModelCatalogs();
        const { engine, agents } = makeEngine({
            modelCatalogs,
            provider: 'copilot',
            capabilities: { loadSession: true },
            onPrompt: (agent, promptId) => {
                agent.update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'plan', description: 'Plan first' }, { name: 'logout', description: 'Sign out' }] });
                agent.say({ id: promptId, result: { stopReason: 'end_turn' } });
            },
        });

        await collect(engine.runTurn(makeRequest({ prompt: '/plan a', isCommand: true, sessionId: 'session-1', systemPrompt: 'You are Ana.' })));

        const prompt = agents[0]?.sent.find(message => message.method === 'session/prompt');

        expect(prompt?.params)
            .toMatchObject({ prompt: [{ type: 'text', text: '/plan a' }] });
        expect(modelCatalogs.getCommands('copilot'))
            .toEqual([{ name: 'plan', description: 'Plan first' }]);
    });

    it('gives a new session the rules on their own before a command, and does not show the reply to them', async () => {
        const { engine, agents } = makeEngine({
            onPrompt: (agent, promptId) => {
                const isCommand = agent.promptTexts().length > 1;

                agent.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: isCommand ? 'The plan' : 'OK' } });
                agent.say({ id: promptId, result: { stopReason: 'end_turn' } });
            },
        });
        const events = await collect(engine.runTurn(makeRequest({ prompt: '/plan a', isCommand: true, systemPrompt: 'You are Ana.' })));

        expect(agents[0]?.promptTexts())
            .toEqual([expect.stringMatching(/^You are Ana\.\n\n/), '/plan a']);
        expect(events.filter(event => event.type !== 'activity' && event.type !== 'text_delta'))
            .toEqual([{ type: 'session', sessionId: 'session-1' }, { type: 'text', text: 'The plan' }, { type: 'turn_finished' }]);
    });

    it('refuses a tool while the rules go in, without a review', async () => {
        const reviewToolCall = vi.fn((): Promise<ToolCallDecision> => Promise.resolve({ isAllowed: true }));
        const answers: SentMessage[] = [];
        const { engine } = makeEngine({
            onPrompt: (agent, promptId) => {
                if (agent.promptTexts().length > 1) {
                    agent.say({ id: promptId, result: { stopReason: 'end_turn' } });

                    return;
                }

                askPermission(agent, 906, { toolCallId: '0:c1', kind: 'execute', title: 'Bash', rawInput: { command: 'touch x' } });
                void agent.answerTo(906)
                    .then((answer) => {
                        answers.push(answer);
                        agent.say({ id: promptId, result: { stopReason: 'end_turn' } });
                    });
            },
        });

        await collect(engine.runTurn(makeRequest({ prompt: '/plan a', isCommand: true, systemPrompt: 'You are Ana.', reviewToolCall })));

        expect(answers[0]?.result)
            .toEqual({ outcome: { outcome: 'selected', optionId: 'no' } });
        expect(reviewToolCall)
            .not.toHaveBeenCalled();
    });

    it('does not report a session that did not take the rules, so the next message starts one with them', async () => {
        const { engine, agents } = makeEngine({
            onPrompt: (agent, promptId) => {
                agent.say({ id: promptId, result: { stopReason: 'cancelled' } });
            },
        });
        const events = await collect(engine.runTurn(makeRequest({ prompt: '/plan a', isCommand: true, systemPrompt: 'You are Ana.' })));

        expect(events)
            .toEqual([{ type: 'turn_error', message: 'Gemini could not start this chat with a command. Send a normal message first.', isUsageLimit: false }]);
        expect(agents[0]?.promptTexts())
            .toHaveLength(1);
    });

    it('says that a command ran when the agent answers with nothing', async () => {
        const { engine } = makeEngine({
            capabilities: { loadSession: true },
            onPrompt: (agent, promptId) => {
                agent.say({ id: promptId, result: { stopReason: 'end_turn' } });
            },
        });
        const command = await collect(engine.runTurn(makeRequest({ prompt: '/compact now', isCommand: true, sessionId: 'session-1' })));
        const message = await collect(engine.runTurn(makeRequest({ sessionId: 'session-1' })));

        expect(command)
            .toContainEqual({ type: 'text', text: 'Gemini ran /compact.' });
        expect(message.some(event => event.type === 'text'))
            .toBe(false);
    });

    it.each([
        ['/init', undefined, 2],
        ['/init', { totalTokens: 5 }, 1],
        ['/compact', undefined, 1],
    ])('waits for the end of %s with the usage %j on an agent that answers early, in %i prompts', async (prompt, usage, count) => {
        const { engine, agents } = makeEngine({
            capabilities: { loadSession: true },
            onPrompt: (agent, promptId) => {
                agent.say({ id: promptId, result: { stopReason: 'end_turn', ...(usage === undefined ? {} : { usage }) } });
            },
        }, undefined, undefined, false, undefined, { answersCommandsEarly: true });

        await collect(engine.runTurn(makeRequest({ prompt, isCommand: true, sessionId: 'session-1' })));

        expect(agents[0]?.promptTexts())
            .toHaveLength(count);
    });

    it('starts each turn in the work mode, also after a command left the session in another one', async () => {
        const sessionResult = { sessionId: 'session-1', modes: { currentModeId: 'plan', availableModes: [{ id: 'agent' }, { id: 'plan' }] } };
        const { engine, agents } = makeEngine({ sessionResult }, undefined, undefined, false, undefined, { workModeId: 'agent' });

        await collect(engine.runTurn(makeRequest()));

        expect(agents[0]?.sent.filter(message => message.method === 'session/set_mode')
            .map(message => message.params))
            .toEqual([{ sessionId: 'session-1', modeId: 'agent' }]);
    });

    it('lists the commands without a prompt and ends the agent', async () => {
        const modelCatalogs = new ProviderModelCatalogs();
        const { engine, agents } = makeEngine({
            modelCatalogs,
            provider: 'grok',
            onNewSession: (agent) => {
                agent.update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact', description: 'Shorten' }, { name: 'workflow' }] });
            },
        });

        await engine.loadCommands();

        expect(modelCatalogs.getCommands('grok'))
            .toEqual([{ name: 'compact', description: 'Shorten' }]);
        expect(agents[0]?.promptTexts())
            .toEqual([]);
        expect(agents[0]?.stdout.writableEnded)
            .toBe(true);
    });

    it('fails to list the commands when no session opens', async () => {
        const { engine } = makeEngine({ failNewSession: 'disk full', modelCatalogs: new ProviderModelCatalogs(), provider: 'grok' });

        await expect(engine.loadCommands()).rejects.toThrow();
    });

    it('stops a turn when the agent switches to a mode that approves calls by itself', async () => {
        const { engine } = makeEngine({
            onPrompt: (agent) => {
                agent.say({ method: 'session/update', params: { sessionId: 'session-1', update: { sessionUpdate: 'current_mode_update', currentModeId: 'autoEdit' } } });
            },
        });
        const events = await collect(engine.runTurn(makeRequest()));

        expect(events.at(-1))
            .toMatchObject({ type: 'turn_error', message: 'Gemini switched to a mode that runs tools without asking, so the turn was stopped.' });
    });

    it('maps each ACP tool kind to the CloudBot rule that reviews it', () => {
        expect(toReviewedCall({ kind: 'edit', locations: [{ path: '/work/x.ts' }], rawInput: { content: 'a' } }))
            .toEqual({ toolName: 'Write', input: { content: 'a', file_path: '/work/x.ts' } });
        expect(toReviewedCall({ kind: 'think', name: 'plan', title: 'Plan' }))
            .toEqual({ toolName: 'acp__plan', input: { title: 'Plan', input: {} } });
    });

    it('reports real ACP usage_update context window and caps it when compactAtTokens is configured', async () => {
        const uncapped = makeEngine({
            onPrompt: (agent, promptId) => {
                agent.update({ sessionUpdate: 'usage_update', used: 120_000, size: 1_000_000 });
                agent.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } });
                agent.say({ id: promptId, result: { stopReason: 'end_turn' } });
            },
        });
        const uncappedEvents = await collect(uncapped.engine.runTurn(makeRequest()));

        expect(uncappedEvents.at(-1))
            .toEqual({ type: 'turn_finished', contextTokens: 120_000, contextWindow: 1_000_000 });

        const capped = makeEngine({
            onPrompt: (agent, promptId) => {
                agent.update({ sessionUpdate: 'usage_update', used: 120_000, size: 1_000_000 });
                agent.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } });
                agent.say({ id: promptId, result: { stopReason: 'end_turn' } });
            },
        }, undefined, undefined, false, undefined, { compactAtTokens: COMPACT_AT_TOKENS });
        const cappedEvents = await collect(capped.engine.runTurn(makeRequest()));

        expect(cappedEvents.at(-1))
            .toEqual({ type: 'turn_finished', contextTokens: 120_000, contextWindow: COMPACT_AT_TOKENS });

        const smallerWindow = makeEngine({
            onPrompt: (agent, promptId) => {
                agent.update({ sessionUpdate: 'usage_update', used: 80_000, size: 200_000 });
                agent.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } });
                agent.say({ id: promptId, result: { stopReason: 'end_turn' } });
            },
        }, undefined, undefined, false, undefined, { compactAtTokens: COMPACT_AT_TOKENS });
        const smallerEvents = await collect(smallerWindow.engine.runTurn(makeRequest()));

        expect(smallerEvents.at(-1))
            .toEqual({ type: 'turn_finished', contextTokens: 80_000, contextWindow: 200_000 });
    });

    it('sends attachment-only turns cleanly for non-image file prompts and image-only prompts', async () => {
        const attachmentPrompt = '⟦from: the owner | instruction⟧\nThe user attached these files. Read them at these paths:\n- /data/uploads/b/clip.mp4 (clip.mp4, application/octet-stream, 13631488 bytes)';
        const fileRun = makeEngine({
            onPrompt: (agent, promptId) => {
                agent.say({ id: promptId, result: { stopReason: 'end_turn' } });
            },
        });

        await collect(fileRun.engine.runTurn(makeRequest({ prompt: attachmentPrompt })));

        const imageRun = makeEngine({
            capabilities: { promptCapabilities: { image: true } },
            onPrompt: (agent, promptId) => {
                agent.say({ id: promptId, result: { stopReason: 'end_turn' } });
            },
        });

        await collect(imageRun.engine.runTurn(makeRequest({ prompt: '', images: [{ mediaType: 'image/png', data: 'iVBORw0K' }] })));

        const filePrompt = fileRun.agents[0]?.sent.find(message => message.method === 'session/prompt')?.params?.prompt;
        const imagePrompt = imageRun.agents[0]?.sent.find(message => message.method === 'session/prompt')?.params?.prompt;

        expect([filePrompt, imagePrompt])
            .toEqual([
                [{ type: 'text', text: attachmentPrompt }],
                [{ type: 'image', mimeType: 'image/png', data: 'iVBORw0K' }],
            ]);
    });
});
