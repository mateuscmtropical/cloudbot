import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';

import { describe, expect, it } from 'vitest';

import {
    AI_MEMORY_AUTO_ALLOWED_TOOLS,
    AI_MEMORY_SERVER_NAME,
    AI_MEMORY_URL_ENV,
    normalizeAiMemoryToolCall,
} from '../../shared/aiMemory.ts';
import { classifyToolCall } from '../approvals/classifyToolCall.ts';
import type { AgentEvent } from './AgentEvent.ts';
import type { McpServerConfig, ToolCall, ToolCallDecision } from './AgentRunner.ts';
import { AgyEngine, readMemoryToolCall } from './AgyEngine.ts';
import type { LoopbackToolServer } from './createLoopbackToolServer.ts';

interface CapturedAgyRun {
    capturedHookReview: ((call: ToolCall, signal: AbortSignal) => Promise<{ isAllowed: boolean; reason?: string }>) | undefined;
    capturedEnv: Record<string, string | undefined> | undefined;
    capturedStdin: string;
    reviewedCalls: ToolCall[];
    events: AgentEvent[];
    controller: AbortController;
}

async function runAgyTurn(options: {
    mcpServers?: Record<string, McpServerConfig>;
    extraEnvironment?: Record<string, string>;
}): Promise<CapturedAgyRun> {
    let capturedHookReview: ((call: ToolCall, signal: AbortSignal) => Promise<{ isAllowed: boolean; reason?: string }>) | undefined;
    let capturedEnv: Record<string, string | undefined> | undefined;
    let capturedStdin = '';

    const loopback = {
        grantTurn(grantOptions: { reviewToolCall: (call: ToolCall, signal: AbortSignal) => Promise<{ isAllowed: boolean; reason?: string }> }) {
            capturedHookReview = grantOptions.reviewToolCall;

            return {
                token: '0'.repeat(64),
                mcpUrl: 'http://127.0.0.1:41234/mcp',
                release: () => undefined,
            };
        },
    } as unknown as LoopbackToolServer;

    const engine = new AgyEngine({
        label: 'Gemini',
        command: '/usr/local/bin/cloudbot-provider',
        args: ['gemini', 'agy'],
        loopback,
        launch: {
            spawnFunction: (_command, _args, spawnOptions) => {
                capturedEnv = spawnOptions.env;
                const child = new EventEmitter() as ChildProcess;
                const stdin = new PassThrough();
                const stdout = new PassThrough();
                const stderr = new PassThrough();

                stdin.on('data', (chunk: Buffer) => {
                    capturedStdin += chunk.toString('utf8');
                });
                child.stdin = stdin;
                child.stdout = stdout;
                child.stderr = stderr;
                queueMicrotask(() => {
                    stdout.end(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'ok' } })}\n`);
                });

                return child;
            },
            signalProcess: () => undefined,
        },
    });

    const tempDir = tmpdir();
    const workspacePrefix = join(tempDir, 'cloudbot-agy-memory-');
    const workspaceDir = mkdtempSync(workspacePrefix);
    const reviewedCalls: ToolCall[] = [];
    const events: AgentEvent[] = [];
    const controller = new AbortController();

    try {
        for await (const event of engine.runTurn({
            botId: 'bot-1',
            prompt: 'hello',
            systemPrompt: 'sys',
            workspaceDir,
            abortSignal: controller.signal,
            ...(options.mcpServers === undefined ? {} : { mcpServers: options.mcpServers }),
            ...(options.extraEnvironment === undefined ? {} : { extraEnvironment: options.extraEnvironment }),
            reviewToolCall: (call): Promise<ToolCallDecision> => {
                reviewedCalls.push(call);

                if (classifyToolCall(call) === 'skip') {
                    return Promise.resolve({ isAllowed: true });
                }

                return Promise.resolve({ isAllowed: false, reason: 'Needs review.' });
            },
        })) {
            events.push(event);
        }
    } finally {
        rmSync(workspaceDir, { recursive: true, force: true });
    }

    return { capturedHookReview, capturedEnv, capturedStdin, reviewedCalls, events, controller };
}

describe('ai-memory tool normalization and daily auto-allowed review boundary', () => {
    it('allows only the eleven known everyday memory tools to skip review across agy and ACP formats', () => {
        AI_MEMORY_AUTO_ALLOWED_TOOLS.forEach((tool) => {
            const agyCall = readMemoryToolCall('call_mcp_tool', {
                ServerName: AI_MEMORY_SERVER_NAME,
                ToolName: tool,
                Arguments: { workspace: 'cloudbot', project: 'bot-1' },
            });

            expect(agyCall)
                .toBeDefined();
            expect(agyCall?.toolName)
                .toBe(`mcp__memory__${tool}`);
            expect(classifyToolCall(agyCall!))
                .toBe('skip');

            const acpVariants = [
                `memory/${tool}`,
                `memory:${tool}`,
                `memory__${tool}`,
                `memory-${tool}`,
                `mcp_memory_${tool}`,
                `memory_${tool}`,
            ];

            acpVariants.forEach((variant) => {
                const normalized = normalizeAiMemoryToolCall(variant, { workspace: 'cloudbot' });

                expect(normalized)
                    .toBeDefined();
                expect(normalized?.toolName)
                    .toBe(`mcp__memory__${tool}`);
                expect(classifyToolCall(normalized!))
                    .toBe('skip');
            });
        });
    });

    it('keeps every other memory tool reviewed or always-ask', () => {
        const reviewedTools = [
            'memory_delete_page',
            'memory_restore_page',
            'memory_install_self_routing',
            'memory_consolidate',
        ];

        reviewedTools.forEach((tool) => {
            const agyCall = readMemoryToolCall('call_mcp_tool', {
                ServerName: AI_MEMORY_SERVER_NAME,
                ToolName: tool,
                Arguments: { workspace: 'cloudbot', project: 'bot-1' },
            });

            expect(agyCall)
                .toBeDefined();
            expect(classifyToolCall(agyCall!))
                .toBe('review');
        });

        const dryRunSweep = readMemoryToolCall('call_mcp_tool', {
            ServerName: AI_MEMORY_SERVER_NAME,
            ToolName: 'memory_forget_sweep',
            Arguments: { workspace: 'cloudbot', project: 'bot-1', dry_run: true },
        });

        expect(dryRunSweep)
            .toBeDefined();
        expect(classifyToolCall(dryRunSweep!))
            .toBe('review');

        ['memory_message_send', 'memory_auto_improve', 'memory_forget_sweep'].forEach((tool) => {
            const alwaysAskCall = readMemoryToolCall('call_mcp_tool', {
                ServerName: AI_MEMORY_SERVER_NAME,
                ToolName: tool,
                Arguments: { workspace: 'cloudbot', project: 'bot-1' },
            });

            expect(alwaysAskCall)
                .toBeDefined();
            expect(classifyToolCall(alwaysAskCall!))
                .toBe('always-ask');
        });
    });

    it('never unwraps calls for other servers, unscoped names, or malformed tool names', () => {
        expect(readMemoryToolCall('call_mcp_tool', { ServerName: 'other', ToolName: 'memory_query', Arguments: {} }))
            .toBeUndefined();
        expect(readMemoryToolCall('call_mcp_tool', { ServerName: AI_MEMORY_SERVER_NAME, ToolName: 'memory_query__evil', Arguments: {} }))
            .toBeUndefined();
        expect(readMemoryToolCall('call_mcp_tool', { ServerName: AI_MEMORY_SERVER_NAME, Arguments: {} }))
            .toBeUndefined();
        expect(normalizeAiMemoryToolCall('memory_query', {}))
            .toBeUndefined();
        expect(normalizeAiMemoryToolCall('mcp__other__memory_query', {}))
            .toBeUndefined();
        expect(normalizeAiMemoryToolCall('other/memory_query', {}))
            .toBeUndefined();
    });

    it('wires mcpServers.memory to CLOUDBOT_AI_MEMORY_URL, prompt note, and review', async () => {
        const address = `http://127.0.0.1:9226/${'a'.repeat(48)}/${'b'.repeat(48)}`;
        const run = await runAgyTurn({
            mcpServers: {
                [AI_MEMORY_SERVER_NAME]: { type: 'http', url: address },
            },
        });

        expect(run.capturedEnv?.[AI_MEMORY_URL_ENV])
            .toBe(address);
        expect(run.capturedStdin)
            .toMatch(/ServerName memory/);
        expect(run.capturedHookReview)
            .toBeDefined();

        const allowedQuery = await run.capturedHookReview!({
            toolName: 'call_mcp_tool',
            input: { ServerName: 'memory', ToolName: 'memory_query', Arguments: { workspace: 'cloudbot', project: 'bot-1' } },
        }, run.controller.signal);

        expect(allowedQuery.isAllowed)
            .toBe(true);
        expect(run.reviewedCalls[0]?.toolName)
            .toBe('mcp__memory__memory_query');

        const reviewedDelete = await run.capturedHookReview!({
            toolName: 'call_mcp_tool',
            input: { ServerName: 'memory', ToolName: 'memory_delete_page', Arguments: { workspace: 'cloudbot', project: 'bot-1' } },
        }, run.controller.signal);

        expect(reviewedDelete.isAllowed)
            .toBe(false);
        expect(run.reviewedCalls[1]?.toolName)
            .toBe('mcp__memory__memory_delete_page');
        expect(run.reviewedCalls)
            .toHaveLength(2);
    });

    it('omits CLOUDBOT_AI_MEMORY_URL and refuses memory calls on helper or no-memory turns', async () => {
        const run = await runAgyTurn({
            extraEnvironment: { [AI_MEMORY_URL_ENV]: 'http://127.0.0.1:9226/mcp' },
        });

        expect(run.capturedEnv?.[AI_MEMORY_URL_ENV])
            .toBeUndefined();
        expect(run.capturedStdin).not.toMatch(/ServerName memory/);
        expect(run.capturedHookReview)
            .toBeDefined();

        const refusedMemory = await run.capturedHookReview!({
            toolName: 'call_mcp_tool',
            input: { ServerName: 'memory', ToolName: 'memory_query', Arguments: {} },
        }, run.controller.signal);

        expect(refusedMemory.isAllowed)
            .toBe(false);
        expect(run.reviewedCalls)
            .toHaveLength(0);
    });

    it('rejects non-loopback memory server URLs', async () => {
        const run = await runAgyTurn({
            mcpServers: {
                [AI_MEMORY_SERVER_NAME]: { type: 'http', url: 'https://example.com/mcp' },
            },
        });

        expect(run.capturedEnv?.[AI_MEMORY_URL_ENV])
            .toBeUndefined();
        expect(run.capturedStdin).not.toMatch(/ServerName memory/);
    });
});
