import { execFileSync } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { AcpEngine } from './AcpEngine.ts';
import { ClaudeCliEngine } from './ClaudeCliEngine.ts';
import { CodexEngine } from './CodexEngine.ts';
import { buildAgentEnvironment } from './createAgentUserSpawn.ts';
import { startLoopbackToolServer } from './createLoopbackToolServer.ts';

interface FakeChild {
    child: ChildProcess;
    stdin: PassThrough;
    stdout: PassThrough;
}

function createFakeChild(): FakeChild {
    const emitter = new EventEmitter();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(emitter, {
        stdin,
        stdout,
        stderr,
        pid: 12345,
        kill: (): boolean => true,
    }) as unknown as ChildProcess;

    return { child, stdin, stdout };
}

function readJsonRpc(line: string): { id?: string | number; method?: string } | undefined {
    try {
        const parsed: unknown = JSON.parse(line);

        return typeof parsed === 'object' && parsed !== null ? parsed : undefined;
    } catch {
        return undefined;
    }
}

describe('agy review wiring', () => {
    it('loads createLoopbackToolServer.ts alone in a fresh node process without a circular import crash', () => {
        const moduleUrl = new URL('./createLoopbackToolServer.ts', import.meta.url).href;
        const [major = 0, minor = 0] = process.versions.node.split('.')
            .map(Number);
        const stripTypesArgs = major > 22 || (major === 22 && minor >= 18) ? [] : ['--experimental-strip-types'];
        const script = `const mod = await import(${JSON.stringify(moduleUrl)}); process.stdout.write(mod.APPROVE_TOOL_NAME);`;
        const output = execFileSync(process.execPath, [...stripTypesArgs, '--input-type=module', '-e', script], { encoding: 'utf8' });

        expect(output)
            .toBe('approve');
    });

    it('passes the agy review environment to the ClaudeCliEngine child and survives buildAgentEnvironment', async () => {
        const loopback = await startLoopbackToolServer('cloudbot', { protectedFolders: ['.gemini', '.claude'] });

        try {
            let capturedEnv: Record<string, string | undefined> | undefined;
            const engine = new ClaudeCliEngine({
                loopback,
                nodeEnv: 'test',
                pathToClaudeCodeExecutable: '/usr/bin/claude',
                spawnFunction: (command: string, args: string[], options: SpawnOptions): ChildProcess => {
                    expect(command)
                        .toBe('/usr/bin/claude');
                    expect(args.length)
                        .toBeGreaterThan(0);
                    capturedEnv = options.env;

                    const { child, stdout } = createFakeChild();

                    setImmediate(() => {
                        stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })}\n`);
                        stdout.end();
                        child.emit('exit', 0, null);
                    });

                    return child;
                },
                signalProcess: () => undefined,
                endLeftovers: () => undefined,
            });
            const events: unknown[] = [];

            for await (const event of engine.runTurn({
                botId: 'bot-1',
                workspaceDir: tmpdir(),
                prompt: 'hello',
                abortSignal: new AbortController().signal,
                extraEnvironment: {
                    CLOUDBOT_AGY_REVIEW_URL: 'http://127.0.0.1:1/spoofed',
                    CLOUDBOT_AGY_REVIEW_TOKEN: 'spoofed',
                },
            })) {
                events.push(event);
            }

            expect(events.length)
                .toBeGreaterThan(0);
            expect(capturedEnv?.CLOUDBOT_AGY_REVIEW_URL)
                .toMatch(/^http:\/\/127\.0\.0\.1:\d+\/agy-review$/);
            expect(capturedEnv?.CLOUDBOT_AGY_REVIEW_TOKEN)
                .toMatch(/^[a-f0-9]{64}$/);

            const turn = loopback.grantTurn({
                tools: [],
                reviewToolCall: () => Promise.resolve({ isAllowed: false, reason: 'denied' }),
            });

            try {
                const agentEnv = buildAgentEnvironment('cloudbot-agent', { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9999' }, turn.agyReviewEnvironment);

                expect(agentEnv.CLOUDBOT_AGY_REVIEW_URL)
                    .toBe(turn.agyReviewUrl);
                expect(agentEnv.CLOUDBOT_AGY_REVIEW_TOKEN)
                    .toBe(turn.agyReviewToken);
            } finally {
                turn.release();
            }
        } finally {
            await loopback.close();
        }
    });

    it('passes the agy review environment to the CodexEngine child and shell environment policy', async () => {
        const loopback = await startLoopbackToolServer('cloudbot', { protectedFolders: ['.gemini', '.codex'] });
        const tempDir = mkdtempSync(join(tmpdir(), 'codex-agy-review-env-'));

        try {
            let capturedEnv: Record<string, string | undefined> | undefined;
            let capturedArgs: string[] = [];
            const engine = new CodexEngine({
                codexPath: '/usr/bin/codex',
                codexHomeFor: () => join(tempDir, 'codex-home'),
                loopback,
                spawnFunction: (command: string, args: string[], options: SpawnOptions): ChildProcess => {
                    expect(command)
                        .toBe('/usr/bin/codex');
                    capturedArgs = args;
                    capturedEnv = options.env;

                    const { child, stdin, stdout } = createFakeChild();
                    const stdinLines = createInterface({ input: stdin, crlfDelay: Infinity });

                    stdinLines.on('line', (line) => {
                        const message = readJsonRpc(line);

                        if (message?.id === undefined) {
                            return;
                        }

                        if (message.method === 'initialize') {
                            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} })}\n`);
                        } else if (message.method === 'model/list') {
                            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { data: [] } })}\n`);
                        } else if (message.method === 'thread/start') {
                            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { thread: { id: 'thread-1' } } })}\n`);
                        } else if (message.method === 'turn/start') {
                            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { turn: { id: 'turn-1' } } })}\n`);
                            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } })}\n`);
                            setImmediate(() => {
                                stdinLines.close();
                                stdout.end();
                                child.emit('exit', 0, null);
                            });
                        }
                    });

                    return child;
                },
                signalProcess: () => undefined,
            });
            const events: unknown[] = [];

            for await (const event of engine.runTurn({
                botId: 'bot-1',
                workspaceDir: tempDir,
                prompt: 'hello',
                abortSignal: new AbortController().signal,
            })) {
                events.push(event);
            }

            const reviewUrl = capturedEnv?.CLOUDBOT_AGY_REVIEW_URL;
            const reviewToken = capturedEnv?.CLOUDBOT_AGY_REVIEW_TOKEN;

            expect(events.length)
                .toBeGreaterThan(0);
            expect(reviewUrl)
                .toMatch(/^http:\/\/127\.0\.0\.1:\d+\/agy-review$/);
            expect(reviewToken)
                .toMatch(/^[a-f0-9]{64}$/);
            expect(capturedArgs)
                .toContain(`shell_environment_policy.set.CLOUDBOT_AGY_REVIEW_URL=${JSON.stringify(reviewUrl)}`);
            expect(capturedArgs)
                .toContain(`shell_environment_policy.set.CLOUDBOT_AGY_REVIEW_TOKEN=${JSON.stringify(reviewToken)}`);
        } finally {
            rmSync(tempDir, { recursive: true, force: true });
            await loopback.close();
        }
    });

    it('passes the agy review environment to the AcpEngine child', async () => {
        const loopback = await startLoopbackToolServer('cloudbot', { protectedFolders: ['.gemini'] });
        const tempDir = mkdtempSync(join(tmpdir(), 'acp-agy-review-env-'));

        try {
            let capturedEnv: Record<string, string | undefined> | undefined;
            const engine = new AcpEngine({
                label: 'Gemini',
                command: '/usr/bin/gemini',
                args: ['--acp'],
                homeFor: () => join(tempDir, 'acp-home'),
                protectedFolders: ['.gemini'],
                loopback,
                spawnFunction: (command: string, args: string[], options: SpawnOptions): ChildProcess => {
                    expect(command)
                        .toBe('/usr/bin/gemini');
                    expect(args)
                        .toEqual(['--acp']);
                    capturedEnv = options.env;

                    const { child, stdin, stdout } = createFakeChild();
                    const stdinLines = createInterface({ input: stdin, crlfDelay: Infinity });

                    stdinLines.on('line', (line) => {
                        const message = readJsonRpc(line);

                        if (message?.id === undefined) {
                            return;
                        }

                        if (message.method === 'initialize') {
                            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { agentCapabilities: {} } })}\n`);
                        } else if (message.method === 'session/new') {
                            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'session-1' } })}\n`);
                        } else if (message.method === 'session/prompt') {
                            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } })}\n`);
                            setImmediate(() => {
                                stdinLines.close();
                                stdout.end();
                                child.emit('exit', 0, null);
                            });
                        }
                    });

                    return child;
                },
                signalProcess: () => undefined,
            });
            const events: unknown[] = [];

            for await (const event of engine.runTurn({
                botId: 'bot-1',
                workspaceDir: tempDir,
                prompt: 'hello',
                abortSignal: new AbortController().signal,
            })) {
                events.push(event);
            }

            expect(events.length)
                .toBeGreaterThan(0);
            expect(capturedEnv?.CLOUDBOT_AGY_REVIEW_URL)
                .toMatch(/^http:\/\/127\.0\.0\.1:\d+\/agy-review$/);
            expect(capturedEnv?.CLOUDBOT_AGY_REVIEW_TOKEN)
                .toMatch(/^[a-f0-9]{64}$/);
        } finally {
            rmSync(tempDir, { recursive: true, force: true });
            await loopback.close();
        }
    });
});
