import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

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
            } catch (error) {
                reject(error);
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

        assert.ok('call' in prepared);
        assert.equal(prepared.call.toolName, 'Bash');
        assert.equal(classifyToolCall(prepared.call), 'always-ask');
    });

    it('refuses calls naming a protected folder', () => {
        const prepared = prepareAgyReviewCall('read_file', { Path: '/etc/agy/hooks.json' }, ['/etc/agy']);

        assert.deepEqual(prepared, { refusal: AGY_PROTECTED_REASON });
    });

    it('never skips unknown or colliding unclassified agy tool names', () => {
        const unknown = prepareAgyReviewCall('future_agy_tool', { foo: 'bar' }, []);

        assert.ok('call' in unknown);
        assert.equal(classifyToolCall(unknown.call), 'review');

        const collidingBuiltIn = prepareAgyReviewCall('Agent', { prompt: 'do work' }, []);

        assert.ok('call' in collidingBuiltIn);
        assert.equal(collidingBuiltIn.call.toolName, 'agy:Agent');
        assert.equal(classifyToolCall(collidingBuiltIn.call), 'review');

        const collidingInternalMcp = prepareAgyReviewCall('mcp__cloudbot__browser_open', { url: 'https://example.com' }, []);

        assert.ok('call' in collidingInternalMcp);
        assert.equal(classifyToolCall(collidingInternalMcp.call), 'review');

        const protoName = prepareAgyReviewCall('toString', {}, []);

        assert.ok('call' in protoName);
        assert.equal(classifyToolCall(protoName.call), 'review');
    });

    it('unwraps external call_mcp_tool calls for stricter classification without trusting internal server names', () => {
        const charge = prepareAgyReviewCall('call_mcp_tool', { ServerName: 'stripe', ToolName: 'create_charge', Arguments: { amount: 100 } }, []);

        assert.ok('call' in charge);
        assert.equal(charge.call.toolName, 'mcp__stripe__create_charge');
        assert.equal(classifyToolCall(charge.call), 'owner-only');

        const spoofedOwn = prepareAgyReviewCall('call_mcp_tool', { ServerName: 'cloudbot', ToolName: 'browser_open', Arguments: {} }, []);

        assert.ok('call' in spoofedOwn);
        assert.equal(spoofedOwn.call.toolName, 'call_mcp_tool');
        assert.equal(classifyToolCall(spoofedOwn.call), 'review');

        const spoofedSeparator = prepareAgyReviewCall('call_mcp_tool', { ServerName: 'cloudbot__x', ToolName: 'browser_open', Arguments: {} }, []);

        assert.ok('call' in spoofedSeparator);
        assert.equal(spoofedSeparator.call.toolName, 'call_mcp_tool');
        assert.equal(classifyToolCall(spoofedSeparator.call), 'review');
    });
});

describe('agy shell hook review over loopback server', () => {
    it('fails closed when review env vars are missing or malformed', async () => {
        const missing = await runHook(JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }), {});

        assert.equal(missing.decision, 'deny');

        const badHost = await runHook(JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }), {
            CLOUDBOT_AGY_REVIEW_URL: 'http://127.0.0.2:1234/agy-review',
            CLOUDBOT_AGY_REVIEW_TOKEN: 'a'.repeat(64),
        });

        assert.equal(badHost.decision, 'deny');

        const badPort = await runHook(JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }), {
            CLOUDBOT_AGY_REVIEW_URL: 'http://127.0.0.1:99999/agy-review',
            CLOUDBOT_AGY_REVIEW_TOKEN: 'a'.repeat(64),
        });

        assert.equal(badPort.decision, 'deny');
    });

    it('reviews shell-started agy calls for the turn and preserves allow/deny decisions', async () => {
        const seen: ToolCall[] = [];
        const server = await startLoopbackToolServer('cloudbot', { protectedFolders: ['/protected/agy'] });

        try {
            const turn = server.grantTurn({
                tools: [],
                disallowedTools: ['WebFetch'],
                reviewToolCall: async (call: ToolCall): Promise<ToolCallDecision> => {
                    seen.push(call);

                    if (call.toolName === 'Bash') {
                        return { isAllowed: true };
                    }

                    return { isAllowed: false, reason: 'Owner denied edit.', isOwnerDenial: true };
                },
            });

            const allowed = await runHook(
                JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } } }),
                turn.agyReviewEnvironment,
            );

            assert.deepEqual(allowed, { decision: 'auto_approve' });
            assert.equal(seen.length, 1);
            assert.equal(seen[0]?.toolName, 'Bash');

            const denied = await runHook(
                JSON.stringify({ toolCall: { name: 'write_file', args: { Path: '/workspace/a.txt', Content: 'hi' } } }),
                turn.agyReviewEnvironment,
            );

            assert.deepEqual(denied, { decision: 'deny', reason: 'Owner denied edit.' });
            assert.equal(seen.length, 2);

            // Repeated identical call after owner denial is refused without calling reviewToolCall again.
            const repeated = await runHook(
                JSON.stringify({ toolCall: { name: 'write_file', args: { Path: '/workspace/a.txt', Content: 'hi' } } }),
                turn.agyReviewEnvironment,
            );

            assert.equal(repeated.decision, 'deny');
            assert.equal(seen.length, 2);

            turn.forgetRefusals();

            const afterForget = await runHook(
                JSON.stringify({ toolCall: { name: 'write_file', args: { Path: '/workspace/a.txt', Content: 'hi' } } }),
                turn.agyReviewEnvironment,
            );

            assert.equal(afterForget.decision, 'deny');
            assert.equal(seen.length, 3);

            // Disallowed normalized tool name is refused before reviewToolCall runs.
            const blocked = await runHook(
                JSON.stringify({ toolCall: { name: 'read_url_content', args: { Url: 'https://example.com' } } }),
                turn.agyReviewEnvironment,
            );

            assert.equal(blocked.decision, 'deny');
            assert.equal(seen.length, 3);

            // Protected folder (configured or turn folder) is refused before reviewToolCall runs.
            const protectedCall = await runHook(
                JSON.stringify({ toolCall: { name: 'read_file', args: { Path: '/protected/agy/config.json' } } }),
                turn.agyReviewEnvironment,
            );

            assert.deepEqual(protectedCall, { decision: 'deny', reason: AGY_PROTECTED_REASON });
            assert.equal(seen.length, 3);

            const turnFolderCall = await runHook(
                JSON.stringify({ toolCall: { name: 'read_file', args: { Path: `${turn.folder}/mcp.json` } } }),
                turn.agyReviewEnvironment,
            );

            assert.deepEqual(turnFolderCall, { decision: 'deny', reason: AGY_PROTECTED_REASON });
            assert.equal(seen.length, 3);

            // Released turn denies subsequent hook calls.
            turn.release();

            const afterRelease = await runHook(
                JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }),
                turn.agyReviewEnvironment,
            );

            assert.equal(afterRelease.decision, 'deny');
        } finally {
            await server.close();
        }
    });

    it('isolates the agy review token from /mcp and enforces Origin checks', async () => {
        const server = await startLoopbackToolServer('cloudbot');

        try {
            const turn = server.grantTurn({
                tools: [],
                reviewToolCall: async (): Promise<ToolCallDecision> => ({ isAllowed: true }),
            });

            // Review token must not authenticate to /mcp.
            const mcpWithReviewToken = await postRaw(
                turn.mcpUrl,
                { authorization: `Bearer ${turn.agyReviewToken}` },
                JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
            );

            assert.match(mcpWithReviewToken.body, /The turn is not known/);

            // MCP token must not authenticate to /agy-review.
            const reviewWithMcpToken = await postRaw(
                turn.agyReviewUrl,
                { authorization: `Bearer ${turn.token}` },
                JSON.stringify({ tool_name: 'run_command', input: { CommandLine: 'ls' } }),
            );

            assert.equal(reviewWithMcpToken.status, 401);

            // Browser Origin header is refused on /agy-review.
            const foreignOrigin = await postRaw(
                turn.agyReviewUrl,
                { authorization: `Bearer ${turn.agyReviewToken}`, origin: 'https://evil.example' },
                JSON.stringify({ tool_name: 'run_command', input: { CommandLine: 'ls' } }),
            );

            assert.equal(foreignOrigin.status, 403);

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
                reviewToolCall: async (): Promise<ToolCallDecision> => {
                    throw new Error('reviewer crashed');
                },
            });

            const failed = await runHook(
                JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }),
                failingTurn.agyReviewEnvironment,
            );

            assert.equal(failed.decision, 'deny');
            failingTurn.release();

            let aborted = false;
            const hangingTurn = server.grantTurn({
                tools: [],
                reviewToolCall: async (_call: ToolCall, signal: AbortSignal): Promise<ToolCallDecision> => new Promise((resolve) => {
                    signal.addEventListener('abort', () => {
                        aborted = true;
                        resolve({ isAllowed: false, reason: 'Aborted.' });
                    }, { once: true });
                }),
            });

            const hookProcess = spawn(process.execPath, [HOOK_PATH], {
                env: { PATH: process.env.PATH ?? '', ...hangingTurn.agyReviewEnvironment },
                stdio: ['pipe', 'pipe', 'pipe'],
            });

            hookProcess.stdin.end(JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }));

            await new Promise<void>((resolve) => {
                setTimeout(resolve, 50);
            });
            hookProcess.kill('SIGKILL');
            await new Promise<void>((resolve) => {
                hookProcess.once('close', () => resolve());
            });
            await new Promise<void>((resolve) => {
                setTimeout(resolve, 50);
            });

            assert.equal(aborted, true);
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
                reviewToolCall: async (): Promise<ToolCallDecision> => ({ isAllowed: true }),
            });

            const allowed = await runHook(
                JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }),
                {
                    CLOUDBOT_AGY_REVIEW_URL: turn.mcpUrl,
                    CLOUDBOT_TOOLS_TOKEN: turn.token,
                },
            );

            assert.deepEqual(allowed, { decision: 'auto_approve' });
            turn.release();
        } finally {
            await server.close();
        }
    });
});
