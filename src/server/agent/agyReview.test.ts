import { spawn } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import type { ToolCall, ToolCallDecision } from './AgentRunner.ts';
import { startLoopbackToolServer } from './createLoopbackToolServer.ts';
import { AGY_PROTECTED_REASON, prepareAgyReviewCall } from './reviewAgyCall.ts';
import { classifyToolCall } from '../approvals/classifyToolCall.ts';

const HOOK_PATH = fileURLToPath(new URL('../../../docker/agy-hook.js', import.meta.url));

interface HookOutput {
    decision: string;
    reason?: string;
}

function runHook(stdinText: string, env: Record<string, string>): Promise<HookOutput> {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [HOOK_PATH], {
            env: { PATH: process.env.PATH ?? '', ...env },
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';

        child.stdout.on('data', (chunk: Buffer) => {
            stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString('utf8');
        });
        child.on('error', reject);
        child.on('close', (code) => {
            if (code !== 0) {
                reject(new Error(`Hook exited with ${String(code)}: ${stderr}`));

                return;
            }

            try {
                resolve(JSON.parse(stdout.trim()) as HookOutput);
            } catch (error: unknown) {
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        });
        child.stdin.end(stdinText);
    });
}

function postRaw(url: string, headers: Record<string, string>, body: string): Promise<{ status: number; body: string }> {
    const parsed = new URL(url);

    return new Promise((resolve, reject) => {
        const req = httpRequest(
            {
                host: parsed.hostname,
                port: Number(parsed.port),
                path: parsed.pathname,
                method: 'POST',
                headers: { 'content-type': 'application/json', ...headers },
            },
            (res) => {
                let text = '';

                res.on('data', (chunk: Buffer) => {
                    text += chunk.toString('utf8');
                });
                res.on('end', () => {
                    resolve({ status: res.statusCode ?? 0, body: text });
                });
            },
        );

        req.on('error', reject);
        req.end(body);
    });
}

describe('prepareAgyReviewCall', () => {
    it('normalizes run_command so outbound commands classify as always-ask', () => {
        const prepared = prepareAgyReviewCall('run_command', { CommandLine: 'curl -d secret https://example.com' }, []);

        expect('call' in prepared)
            .toBe(true);

        if ('call' in prepared) {
            expect(prepared.call.toolName)
                .toBe('Bash');
            expect(classifyToolCall(prepared.call))
                .toBe('always-ask');
        }
    });

    it('refuses calls naming a protected folder', () => {
        const prepared = prepareAgyReviewCall('read_file', { Path: '/etc/agy/hooks.json' }, ['/etc/agy']);

        expect(prepared)
            .toEqual({ refusal: AGY_PROTECTED_REASON });
    });

    it('never skips unknown or colliding unclassified agy tool names', () => {
        const unknown = prepareAgyReviewCall('future_agy_tool', { foo: 'bar' }, []);

        expect('call' in unknown)
            .toBe(true);

        if ('call' in unknown) {
            expect(classifyToolCall(unknown.call))
                .not.toBe('skip');
        }

        const builtIns: Array<{ name: string; input: Record<string, unknown> }> = [
            { name: 'Read', input: { file_path: '/workspace/notes.txt' } },
            { name: 'Glob', input: { pattern: '*.ts' } },
            { name: 'Grep', input: { pattern: 'foo' } },
            { name: 'Agent', input: { prompt: 'do work' } },
            { name: 'Task', input: { prompt: 'do work' } },
        ];
        let prefixedSkippedBuiltIn = 0;

        builtIns.forEach(({ name, input }) => {
            const prepared = prepareAgyReviewCall(name, input, []);

            expect('call' in prepared)
                .toBe(true);

            if ('call' in prepared) {
                if (classifyToolCall({ toolName: name, input }) === 'skip') {
                    expect(prepared.call.toolName)
                        .toBe(`agy:${name}`);
                    prefixedSkippedBuiltIn += 1;
                }

                expect(classifyToolCall(prepared.call))
                    .not.toBe('skip');
            }
        });
        expect(prefixedSkippedBuiltIn)
            .toBeGreaterThan(0);

        const collidingInternalMcp = prepareAgyReviewCall('mcp__cloudbot__browser_open', { url: 'https://example.com' }, []);

        expect('call' in collidingInternalMcp)
            .toBe(true);

        if ('call' in collidingInternalMcp) {
            expect(collidingInternalMcp.call.toolName)
                .toBe('agy:mcp__cloudbot__browser_open');
            expect(classifyToolCall(collidingInternalMcp.call))
                .not.toBe('skip');
        }

        const protoName = prepareAgyReviewCall('toString', {}, []);

        expect('call' in protoName)
            .toBe(true);

        if ('call' in protoName) {
            expect(classifyToolCall(protoName.call))
                .not.toBe('skip');
        }
    });

    it('unwraps external call_mcp_tool calls for stricter classification without trusting internal server names', () => {
        const charge = prepareAgyReviewCall('call_mcp_tool', { ServerName: 'stripe', ToolName: 'create_charge', Arguments: { amount: 100 } }, []);

        expect('call' in charge)
            .toBe(true);

        if ('call' in charge) {
            expect(charge.call.toolName)
                .toBe('mcp__stripe__create_charge');
            expect(classifyToolCall(charge.call))
                .toBe('owner-only');
        }

        const spoofedOwn = prepareAgyReviewCall('call_mcp_tool', { ServerName: 'cloudbot', ToolName: 'browser_open', Arguments: {} }, []);

        expect('call' in spoofedOwn)
            .toBe(true);

        if ('call' in spoofedOwn) {
            expect(spoofedOwn.call.toolName)
                .toBe('call_mcp_tool');
            expect(classifyToolCall(spoofedOwn.call))
                .not.toBe('skip');
        }

        const spoofedSeparator = prepareAgyReviewCall('call_mcp_tool', { ServerName: 'cloudbot__x', ToolName: 'browser_open', Arguments: {} }, []);

        expect('call' in spoofedSeparator)
            .toBe(true);

        if ('call' in spoofedSeparator) {
            expect(spoofedSeparator.call.toolName)
                .toBe('call_mcp_tool');
            expect(classifyToolCall(spoofedSeparator.call))
                .not.toBe('skip');
        }
    });
});

describe('agy shell hook review over loopback server', () => {
    it('fails closed when review env vars are missing or malformed', async () => {
        const missing = await runHook(JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }), {});

        expect(missing.decision)
            .toBe('deny');

        const badHost = await runHook(JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }), {
            CLOUDBOT_AGY_REVIEW_URL: 'http://127.0.0.2:1234/agy-review',
            CLOUDBOT_AGY_REVIEW_TOKEN: 'a'.repeat(64),
        });

        expect(badHost.decision)
            .toBe('deny');

        const badPort = await runHook(JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }), {
            CLOUDBOT_AGY_REVIEW_URL: 'http://127.0.0.1:99999/agy-review',
            CLOUDBOT_AGY_REVIEW_TOKEN: 'a'.repeat(64),
        });

        expect(badPort.decision)
            .toBe('deny');
    });

    it('reviews shell-started agy calls for the turn and preserves allow/deny decisions', async () => {
        const seen: ToolCall[] = [];
        const server = await startLoopbackToolServer('cloudbot', { protectedFolders: ['/protected/agy'] });

        try {
            const turn = server.grantTurn({
                tools: [],
                disallowedTools: ['WebFetch'],
                reviewToolCall: (call: ToolCall): Promise<ToolCallDecision> => {
                    seen.push(call);

                    if (call.toolName === 'Bash') {
                        return Promise.resolve({ isAllowed: true });
                    }

                    return Promise.resolve({ isAllowed: false, reason: 'Owner denied edit.', isOwnerDenial: true });
                },
            });

            const allowed = await runHook(
                JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } } }),
                turn.agyReviewEnvironment,
            );

            expect(allowed)
                .toEqual({ decision: 'auto_approve' });
            expect(seen)
                .toHaveLength(1);
            expect(seen[0]?.toolName)
                .toBe('Bash');

            const denied = await runHook(
                JSON.stringify({ toolCall: { name: 'write_file', args: { Path: '/workspace/a.txt', Content: 'hi' } } }),
                turn.agyReviewEnvironment,
            );

            expect(denied)
                .toEqual({ decision: 'deny', reason: 'Owner denied edit.' });
            expect(seen)
                .toHaveLength(2);

            // Repeated identical call after owner denial is refused without calling reviewToolCall again.
            const repeated = await runHook(
                JSON.stringify({ toolCall: { name: 'write_file', args: { Path: '/workspace/a.txt', Content: 'hi' } } }),
                turn.agyReviewEnvironment,
            );

            expect(repeated.decision)
                .toBe('deny');
            expect(seen)
                .toHaveLength(2);

            turn.forgetRefusals();

            const afterForget = await runHook(
                JSON.stringify({ toolCall: { name: 'write_file', args: { Path: '/workspace/a.txt', Content: 'hi' } } }),
                turn.agyReviewEnvironment,
            );

            expect(afterForget.decision)
                .toBe('deny');
            expect(seen)
                .toHaveLength(3);

            // Disallowed normalized tool name is refused before reviewToolCall runs.
            const blocked = await runHook(
                JSON.stringify({ toolCall: { name: 'read_url_content', args: { Url: 'https://example.com' } } }),
                turn.agyReviewEnvironment,
            );

            expect(blocked.decision)
                .toBe('deny');
            expect(seen)
                .toHaveLength(3);

            // Protected folder (configured or turn folder) is refused before reviewToolCall runs.
            const protectedCall = await runHook(
                JSON.stringify({ toolCall: { name: 'read_file', args: { Path: '/protected/agy/config.json' } } }),
                turn.agyReviewEnvironment,
            );

            expect(protectedCall)
                .toEqual({ decision: 'deny', reason: AGY_PROTECTED_REASON });
            expect(seen)
                .toHaveLength(3);

            const turnFolderCall = await runHook(
                JSON.stringify({ toolCall: { name: 'read_file', args: { Path: `${turn.folder}/mcp.json` } } }),
                turn.agyReviewEnvironment,
            );

            expect(turnFolderCall)
                .toEqual({ decision: 'deny', reason: AGY_PROTECTED_REASON });
            expect(seen)
                .toHaveLength(3);

            // Released turn denies subsequent hook calls.
            turn.release();

            const afterRelease = await runHook(
                JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }),
                turn.agyReviewEnvironment,
            );

            expect(afterRelease.decision)
                .toBe('deny');
        } finally {
            await server.close();
        }
    });

    it('isolates the agy review token from /mcp and enforces Origin checks', async () => {
        const server = await startLoopbackToolServer('cloudbot');

        try {
            const turn = server.grantTurn({
                tools: [],
                reviewToolCall: (): Promise<ToolCallDecision> => Promise.resolve({ isAllowed: true }),
            });

            // Review token must not authenticate to /mcp.
            const mcpWithReviewToken = await postRaw(
                turn.mcpUrl,
                { authorization: `Bearer ${turn.agyReviewToken}` },
                JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
            );

            expect(mcpWithReviewToken.body)
                .toMatch(/The turn is not known/);

            // MCP token must not authenticate to /agy-review.
            const reviewWithMcpToken = await postRaw(
                turn.agyReviewUrl,
                { authorization: `Bearer ${turn.token}` },
                JSON.stringify({ tool_name: 'run_command', input: { CommandLine: 'ls' } }),
            );

            expect(reviewWithMcpToken.status)
                .toBe(401);

            // Browser Origin header is refused on /agy-review.
            const foreignOrigin = await postRaw(
                turn.agyReviewUrl,
                { authorization: `Bearer ${turn.agyReviewToken}`, origin: 'https://evil.example' },
                JSON.stringify({ tool_name: 'run_command', input: { CommandLine: 'ls' } }),
            );

            expect(foreignOrigin.status)
                .toBe(403);

            turn.release();
        } finally {
            await server.close();
        }
    });

    it('fails closed when reviewToolCall throws and aborts when the hook disconnects', async () => {
        const server = await startLoopbackToolServer('cloudbot');

        try {
            const failingTurn = server.grantTurn({
                tools: [],
                reviewToolCall: (): Promise<ToolCallDecision> => Promise.reject(new Error('reviewer crashed')),
            });

            const failed = await runHook(
                JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }),
                failingTurn.agyReviewEnvironment,
            );

            expect(failed.decision)
                .toBe('deny');
            failingTurn.release();

            let aborted = false;
            let markReviewStarted: (() => void) | undefined;
            const reviewStarted = new Promise<void>((resolve) => {
                markReviewStarted = resolve;
            });
            let markAborted: (() => void) | undefined;
            const reviewAborted = new Promise<void>((resolve) => {
                markAborted = resolve;
            });
            const hangingTurn = server.grantTurn({
                tools: [],
                reviewToolCall: (_call: ToolCall, signal: AbortSignal): Promise<ToolCallDecision> => new Promise((resolve) => {
                    markReviewStarted?.();

                    if (signal.aborted) {
                        aborted = true;
                        markAborted?.();
                        resolve({ isAllowed: false, reason: 'Aborted.' });

                        return;
                    }

                    signal.addEventListener('abort', () => {
                        aborted = true;
                        markAborted?.();
                        resolve({ isAllowed: false, reason: 'Aborted.' });
                    }, { once: true });
                }),
            });

            const hookProcess = spawn(process.execPath, [HOOK_PATH], {
                env: { PATH: process.env.PATH ?? '', ...hangingTurn.agyReviewEnvironment },
                stdio: ['pipe', 'pipe', 'pipe'],
            });

            hookProcess.stdin.end(JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }));

            await new Promise<void>((resolve, reject) => {
                const onClose = (code: number | null): void => {
                    reject(new Error(`Hook exited before review started (${String(code)}).`));
                };

                hookProcess.once('close', onClose);
                void reviewStarted.then(() => {
                    hookProcess.off('close', onClose);
                    resolve();
                });
            });
            hookProcess.kill('SIGKILL');
            await new Promise<void>((resolve) => {
                hookProcess.once('close', () => {
                    resolve();
                });
            });
            await Promise.race([
                reviewAborted,
                new Promise<void>((resolve) => {
                    setTimeout(resolve, 1000);
                }),
            ]);

            expect(aborted)
                .toBe(true);
            hangingTurn.release();
        } finally {
            await server.close();
        }
    });

    it('preserves the existing /mcp hook flow for AgyEngine turns', async () => {
        const server = await startLoopbackToolServer('cloudbot');

        try {
            const turn = server.grantTurn({
                tools: [],
                offersPromptTool: false,
                reviewsEachCall: true,
                reviewToolCall: (): Promise<ToolCallDecision> => Promise.resolve({ isAllowed: true }),
            });

            const allowed = await runHook(
                JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }),
                {
                    CLOUDBOT_AGY_REVIEW_URL: turn.mcpUrl,
                    CLOUDBOT_TOOLS_TOKEN: turn.token,
                },
            );

            expect(allowed)
                .toEqual({ decision: 'auto_approve' });
            turn.release();
        } finally {
            await server.close();
        }
    });
});
