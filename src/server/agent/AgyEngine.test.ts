import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';

import type { AgentEvent } from './AgentEvent.ts';
import type { ToolCall, ToolCallDecision } from './AgentRunner.ts';
import { AgyEngine } from './AgyEngine.ts';
import type { LoopbackToolServer, LoopbackTurnGrant } from './createLoopbackToolServer.ts';
import type { ProviderModelCatalog } from '../providers/ProviderModelCatalogs.ts';

class FakeAgy extends EventEmitter {
    readonly stdin = new PassThrough();
    readonly stdout = new PassThrough();
    readonly stderr = new PassThrough();
    pid = 4242;
}

interface Fixture {
    engine: AgyEngine;
    agy: FakeAgy;
    environments: Record<string, string>[];
    grants: LoopbackTurnGrant[];
    signals: string[];
}

const LISTED_MODELS = { models: [{ id: 'gemini-4-neon', label: 'Gemini Neon', efforts: ['low', 'high'], defaultEffort: 'high' }], defaultModel: null, defaultEffort: null };

function makeEngine(catalog?: ProviderModelCatalog): Fixture {
    const agy = new FakeAgy();
    const environments: Record<string, string>[] = [];
    const grants: LoopbackTurnGrant[] = [];
    const signals: string[] = [];
    const loopback: LoopbackToolServer = {
        grantTurn: (grant) => {
            grants.push(grant);

            return {
                folder: '/tmp',
                mcpConfigPath: '',
                settingsPath: '',
                mcpUrl: 'http://127.0.0.1:4100/mcp',
                token: 'a'.repeat(64),
                agyReviewUrl: 'http://127.0.0.1:4100/agy-review',
                agyReviewToken: 'b'.repeat(64),
                agyReviewEnvironment: {},
                noteToolUse: () => undefined,
                withdrawCall: () => undefined,
                forgetRefusals: () => undefined,
                writeFile: () => '',
                allowCall: () => undefined,
                release: () => undefined,
            };
        },
        close: () => Promise.resolve(),
    };
    const engine = new AgyEngine({
        label: 'Gemini',
        command: '/usr/local/bin/cloudbot-provider',
        args: ['gemini', 'agy'],
        loopback,
        models: { read: () => Promise.resolve(catalog) },
        launch: {
            spawnFunction: (_command, _args, options) => {
                environments.push(options.env as Record<string, string>);

                return agy as unknown as ChildProcess;
            },
            signalProcess: (_child, action) => {
                signals.push(action);
            },
        },
    });

    return { engine, agy, environments, grants, signals };
}

describe('AgyEngine models', () => {
    it('ends the turn with a notice when agy no longer lists the chosen model, and sends nothing', async () => {
        const { engine, environments } = makeEngine(LISTED_MODELS);
        const turn = engine.runTurn({ botId: 'bot', workspaceDir: tmpdir(), prompt: 'Hi', model: 'gemini-3.8-flash', effort: 'low', abortSignal: new AbortController().signal });
        const first = await turn.next();

        expect(first.value)
            .toMatchObject({ type: 'turn_error', message: 'Gemini no longer offers the model this bot selected. Choose another model in the header.' });
        expect((await turn.next()).done)
            .toBe(true);
        expect(environments)
            .toEqual([]);
    });
});

// prepareAgentWorkspace changes folder modes, which Windows refuses. CI runs on Linux.
describe.skipIf(process.platform === 'win32')('AgyEngine', () => {
    let workspaceDir: string;

    beforeEach(async () => {
        workspaceDir = await mkdtemp(join(tmpdir(), 'cloudbot-agy-'));
    });

    afterEach(async () => {
        await rm(workspaceDir, { recursive: true, force: true });
    });

    it('sends the prompt and maps the stream to chat events', async () => {
        const { engine, agy, environments, signals } = makeEngine();
        const written: string[] = [];

        agy.stdin.on('data', (chunk: Buffer) => {
            written.push(chunk.toString('utf8'));
        });

        const sessionId = '18a96424-429a-4c7c-9ac0-08967cd7d51a';
        const tool = { name: 'models_set', description: 'Sets models.', inputSchema: { chat: z.string(), schedule: z.object({ kind: z.enum(['interval', 'daily']), everyMinutes: z.number()
            .optional() })
            .optional() }, handler: () => Promise.resolve({ content: [] }) };
        const turn = engine.runTurn({ botId: 'bot', workspaceDir, prompt: 'Hi', sessionId, model: 'opus', effort: 'low', tools: [tool], abortSignal: new AbortController().signal });
        const events: AgentEvent[] = [];
        const reading = (async () => {
            // The events are an async iterator, so `for await` is the only loop form that fits.
            for await (const event of turn) {
                events.push(event);
            }
        })();

        await vi.waitFor(() => {
            expect(environments)
                .toHaveLength(1);
        });
        const lines = [
            { event: 'init', conversation_id: sessionId, init: {} },
            { event: 'step_update', step_update: { step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'ls' } } } },
            { event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'tool', tool_info: { name: 'run_command', output: 'a.txt' } } },
            { event: 'step_update', step_update: { step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Do' } },
            { event: 'step_update', step_update: { step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: 'ne' } },
            { event: 'result', result: { status: 'SUCCESS', response: 'Done' } },
        ];

        agy.stdout.end(lines.map(line => `${JSON.stringify(line)}\n`)
            .join(''));
        await reading;

        const sent = JSON.parse(written.join('')) as { message: { content: { text: string }[] } };

        // agy does not see the arguments of MCP tools, so the prompt lists them with their types before the owner's message.
        expect(sent.message.content[0]?.text)
            .toMatch(/- models_set \{chat: string, schedule\?: \{kind: "interval"\|"daily", everyMinutes\?: number\}\}\n\nHi$/);
        expect(environments[0])
            .toMatchObject({ CLOUDBOT_AGY_CONVERSATION: sessionId, CLOUDBOT_AGY_EFFORT: 'low', CLOUDBOT_AGY_REVIEW_URL: 'http://127.0.0.1:4100/mcp' });
        // agy could not list its models, so no name is passed.
        expect(environments[0])
            .not.toHaveProperty('CLOUDBOT_AGY_MODEL');
        expect(events)
            .toEqual([
                { type: 'session', sessionId },
                { type: 'tool_started', toolUseId: 'agy-2', toolName: 'run_command', input: { CommandLine: 'ls' } },
                { type: 'tool_finished', toolUseId: 'agy-2', isError: false, output: 'a.txt' },
                { type: 'text_delta', text: 'Do' },
                { type: 'text_delta', text: 'ne' },
                // The full text is sent once the step is done, so the chat saves it.
                { type: 'text', text: 'Done' },
                { type: 'turn_finished' },
            ]);
        expect(signals)
            .toContain('KILL');
    });

    it('sends the listed slug of the chosen model and effort', async () => {
        const { engine, agy, environments } = makeEngine(LISTED_MODELS);

        agy.stdout.end();

        const turn = engine.runTurn({ botId: 'bot', workspaceDir, prompt: 'Hi', model: 'gemini-4-neon', effort: 'xhigh', abortSignal: new AbortController().signal });

        await turn.next();
        await turn.return(undefined);

        expect(environments[0])
            .toMatchObject({ CLOUDBOT_AGY_MODEL: 'gemini-4-neon-high' });
        // The slug holds the level, so no second effort goes along.
        expect(environments[0])
            .not.toHaveProperty('CLOUDBOT_AGY_EFFORT');
    });

    it('reviews agy tools as CloudBot calls and refuses its own services', async () => {
        const { engine, agy, grants } = makeEngine();
        const reviewed: ToolCall[] = [];
        const reviewToolCall = (call: ToolCall): Promise<ToolCallDecision> => {
            reviewed.push(call);

            return Promise.resolve({ isAllowed: true });
        };
        const turn = engine.runTurn({ botId: 'bot', workspaceDir, prompt: 'Hi', reviewToolCall, abortSignal: new AbortController().signal });
        const reading = (async () => {
            // The events are an async iterator, so `for await` is the only loop form that fits.
            for await (const event of turn) {
                expect(event)
                    .toBeDefined();
            }
        })();

        await vi.waitFor(() => {
            expect(grants)
                .toHaveLength(1);
        });
        const review = grants[0]!.reviewToolCall;
        const signal = new AbortController().signal;

        expect(await review({ toolName: 'run_command', input: { CommandLine: 'ls -la' } }, signal))
            .toEqual({ isAllowed: true });
        expect(await review({ toolName: 'write_file', input: { Path: '/w/notes.txt', Content: 'hi' } }, signal))
            .toEqual({ isAllowed: true });
        expect(await review({ toolName: 'invoke_subagent', input: {} }, signal))
            .toEqual({ isAllowed: true });
        expect(reviewed)
            .toHaveLength(3);
        expect(reviewed.slice(0, 2)
            .map(call => [call.toolName, call.isUnasked]))
            .toEqual([['Bash', true], ['Write', true]]);
        expect(reviewed[0]?.input)
            .toEqual({ command: 'ls -la' });
        expect(reviewed[1]?.input)
            .toHaveProperty('file_path', '/w/notes.txt');
        // A call to the bot's own tools is read out of call_mcp_tool, so the hook review covers it.
        expect(grants[0]!.readOwnToolCall?.('call_mcp_tool', { ServerName: 'cloudbot', ToolName: 'bot_send', Arguments: { bot: 'CloudBot', text: 'oi' } }))
            .toEqual({ name: 'bot_send', input: { bot: 'CloudBot', text: 'oi' } });
        expect(grants[0]!.readOwnToolCall?.('call_mcp_tool', { ServerName: 'other', ToolName: 'x', Arguments: {} }))
            .toBeUndefined();

        agy.stdout.end();
        await reading;
    });

    it('says the provider is not signed in when agy ends asking for a sign-in', async () => {
        const { engine, agy } = makeEngine();
        const turn = engine.runTurn({ botId: 'bot', workspaceDir, prompt: 'Hi', abortSignal: new AbortController().signal });
        const events: AgentEvent[] = [];
        const reading = (async () => {
            // The events are an async iterator, so `for await` is the only loop form that fits.
            for await (const event of turn) {
                events.push(event);
            }
        })();

        await vi.waitFor(() => {
            expect(agy.listenerCount('error'))
                .toBeGreaterThan(0);
        });
        agy.stderr.write('Error: authentication required. Run \'agy\' to log in, then retry.\n');
        await new Promise((resolve) => {
            setImmediate(resolve);
        });
        agy.stdout.end();
        await reading;

        expect(events)
            .toEqual([{ type: 'turn_error', message: 'Gemini is not signed in. Ask me to connect Gemini.', isUsageLimit: false }]);
    });

    it('finishes a turn that answered when agy repeats an old error of the conversation', async () => {
        const { engine, agy } = makeEngine();
        const turn = engine.runTurn({ botId: 'bot', workspaceDir, prompt: 'Hi', abortSignal: new AbortController().signal });
        const events: AgentEvent[] = [];
        const reading = (async () => {
            // The events are an async iterator, so `for await` is the only loop form that fits.
            for await (const event of turn) {
                events.push(event);
            }
        })();

        await vi.waitFor(() => {
            expect(agy.listenerCount('error'))
                .toBeGreaterThan(0);
        });
        const lines = [
            { event: 'result', result: { status: 'ERROR', response: 'Hello', error: 'API error (attempt 1): request failed: stream idle timeout (5m0s)' } },
            { event: 'result', result: { status: 'ERROR', response: '', error: 'quota exhausted' } },
        ];

        agy.stdout.end(lines.map(line => `${JSON.stringify(line)}\n`)
            .join(''));
        await reading;

        expect(events)
            .toEqual([
                { type: 'turn_finished' },
                { type: 'turn_error', message: 'Gemini: quota exhausted', isUsageLimit: true },
            ]);
    });

    it('carries an attachment-only prompt when the owner sends a file with no text', async () => {
        const { engine, agy } = makeEngine();
        const attachmentPrompt = '⟦from: the owner | instruction⟧\nThe user attached these files. Read them at these paths:\n- /data/uploads/b/clip.mp4 (clip.mp4, application/octet-stream, 13631488 bytes)';
        let sentLine = '';

        agy.stdin.on('data', (chunk: Buffer) => {
            sentLine = `${sentLine}${chunk.toString('utf8')}`;
        });
        const events: AgentEvent[] = [];
        const reading = (async () => {
            for await (const event of engine.runTurn({ botId: 'bot', workspaceDir, prompt: attachmentPrompt, abortSignal: new AbortController().signal })) {
                events.push(event);
            }
        })();

        await vi.waitFor(() => {
            expect(sentLine)
                .toContain('clip.mp4');
        });
        agy.stdout.end(`${JSON.stringify({ event: 'result', result: { status: 'OK', response: 'Watched it.' } })}\n`);
        await reading;

        const parsed = JSON.parse(sentLine.trim()) as { event: string; message: { content: { type: string; text: string }[] } };

        expect(parsed.event)
            .toBe('user');
        expect(parsed.message.content[0]?.text)
            .toContain(attachmentPrompt);
        expect(events)
            .toContainEqual({ type: 'turn_finished' });
    });
});
