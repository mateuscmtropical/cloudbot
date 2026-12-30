import { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { AI_MEMORY_AUTO_ALLOWED_TOOLS, AI_MEMORY_SERVER_NAME } from '../../shared/aiMemory.ts';
import { classifyToolCall } from '../approvals/classifyToolCall.ts';
import { AcpEngine } from './AcpEngine.ts';
import type { AgentEvent } from './AgentEvent.ts';
import type { McpServerConfig, ToolCall, ToolCallDecision } from './AgentRunner.ts';

interface ScriptedPermission {
    toolCall: Record<string, unknown>;
    emitToolCallUpdate?: boolean;
}

interface AcpRunResult {
    sessionMcpServers: unknown[];
    permissionOutcomes: (string | undefined)[];
    reviewedCalls: ToolCall[];
    events: AgentEvent[];
}

async function runAcpMemoryTurn(options: {
    canHttpMcp: boolean;
    mcpServers?: Record<string, McpServerConfig>;
    permissions: ScriptedPermission[];
}): Promise<AcpRunResult> {
    const tempHome = mkdtempSync(join(tmpdir(), 'cloudbot-acp-memory-'));
    const sessionMcpServers: unknown[] = [];
    const permissionOutcomes: (string | undefined)[] = [];
    const reviewedCalls: ToolCall[] = [];
    const events: AgentEvent[] = [];

    try {
        const engine = new AcpEngine({
            label: 'TestACP',
            command: '/usr/local/bin/fake-acp',
            args: ['--acp'],
            homeFor: () => tempHome,
            spawnFunction: () => {
                const child = new ChildProcess();
                const stdin = new PassThrough();
                const stdout = new PassThrough();
                const stderr = new PassThrough();

                child.stdin = stdin;
                child.stdout = stdout;
                child.stderr = stderr;

                const send = (payload: Record<string, unknown>): void => {
                    stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
                };
                const pendingPermissions = new Map<number, (optionId: string | undefined) => void>();
                let nextPermissionId = 1000;

                const askPermission = (scripted: ScriptedPermission): Promise<string | undefined> => {
                    const permissionId = nextPermissionId;

                    nextPermissionId += 1;

                    if (scripted.emitToolCallUpdate === true) {
                        send({
                            method: 'session/update',
                            params: {
                                update: {
                                    sessionUpdate: 'tool_call',
                                    ...scripted.toolCall,
                                },
                            },
                        });
                    }

                    return new Promise<string | undefined>((resolve) => {
                        pendingPermissions.set(permissionId, resolve);
                        send({
                            id: permissionId,
                            method: 'session/request_permission',
                            params: {
                                toolCall: scripted.toolCall,
                                options: [
                                    { optionId: 'allow', kind: 'allow_once' },
                                    { optionId: 'deny', kind: 'reject_once' },
                                ],
                            },
                        });
                    });
                };

                const lines = createInterface({ input: stdin });

                lines.on('line', (line) => {
                    const message = JSON.parse(line) as {
                        id?: number;
                        method?: string;
                        params?: Record<string, unknown>;
                        result?: { outcome?: { optionId?: string } };
                    };

                    if (message.method === undefined && message.id !== undefined) {
                        const resolver = pendingPermissions.get(message.id);

                        if (resolver !== undefined) {
                            pendingPermissions.delete(message.id);
                            resolver(message.result?.outcome?.optionId);
                        }

                        return;
                    }

                    if (message.method === 'initialize') {
                        send({
                            id: message.id,
                            result: {
                                agentCapabilities: {
                                    loadSession: false,
                                    mcpCapabilities: { http: options.canHttpMcp },
                                    promptCapabilities: { image: false },
                                },
                            },
                        });

                        return;
                    }

                    if (message.method === 'session/new') {
                        const rawServers = message.params?.mcpServers;

                        if (Array.isArray(rawServers)) {
                            const servers = rawServers as unknown[];

                            sessionMcpServers.push(...servers);
                        }

                        send({ id: message.id, result: { sessionId: 'sess-1' } });

                        return;
                    }

                    if (message.method === 'session/prompt') {
                        const runScript = options.permissions.reduce<Promise<void>>(
                            (chain, scripted) => chain.then(async () => {
                                const outcome = await askPermission(scripted);

                                permissionOutcomes.push(outcome);
                            }),
                            Promise.resolve(),
                        );

                        void runScript.then(() => {
                            send({ id: message.id, result: { stopReason: 'end_turn' } });
                        });
                    }
                });

                stdin.on('finish', () => {
                    child.emit('exit', 0);
                });

                return child;
            },
            signalProcess: () => undefined,
        });

        const controller = new AbortController();

        for await (const event of engine.runTurn({
            botId: 'bot-1',
            workspaceDir: tempHome,
            prompt: 'hello',
            abortSignal: controller.signal,
            ...(options.mcpServers === undefined ? {} : { mcpServers: options.mcpServers }),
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

        return { sessionMcpServers, permissionOutcomes, reviewedCalls, events };
    } finally {
        rmSync(tempHome, { recursive: true, force: true });
    }
}

describe('AcpEngine ai-memory MCP hookup', () => {
    it('passes the memory server over HTTP MCP and keeps only the everyday deterministic memory tools free of review', async () => {
        const allowedPermissions: ScriptedPermission[] = [
            { toolCall: { toolCallId: 'c1', name: `memory/${AI_MEMORY_AUTO_ALLOWED_TOOLS[0]}`, rawInput: { workspace: 'cloudbot' } } },
            { toolCall: { toolCallId: 'c2', name: `memory:${AI_MEMORY_AUTO_ALLOWED_TOOLS[1]}`, rawInput: { workspace: 'cloudbot' } } },
            { toolCall: { toolCallId: 'c3', name: `mcp_memory_${AI_MEMORY_AUTO_ALLOWED_TOOLS[2]}`, rawInput: { workspace: 'cloudbot' } }, emitToolCallUpdate: true },
            { toolCall: { toolCallId: 'c4', name: `memory-${AI_MEMORY_AUTO_ALLOWED_TOOLS[3]}`, rawInput: { workspace: 'cloudbot' } } },
            { toolCall: { toolCallId: 'c5', title: `memory_${AI_MEMORY_AUTO_ALLOWED_TOOLS[4]}`, rawInput: { workspace: 'cloudbot' } } },
            { toolCall: { toolCallId: 'c6', name: `memory/${AI_MEMORY_AUTO_ALLOWED_TOOLS[5]}`, rawInput: { workspace: 'cloudbot' } } },
            { toolCall: { toolCallId: 'c7', name: `memory:${AI_MEMORY_AUTO_ALLOWED_TOOLS[6]}`, rawInput: { workspace: 'cloudbot' } } },
            { toolCall: { toolCallId: 'c8', name: `mcp_memory_${AI_MEMORY_AUTO_ALLOWED_TOOLS[7]}`, rawInput: { workspace: 'cloudbot' } } },
            { toolCall: { toolCallId: 'c9', name: `memory-${AI_MEMORY_AUTO_ALLOWED_TOOLS[8]}`, rawInput: { workspace: 'cloudbot' } } },
            { toolCall: { toolCallId: 'c10', title: `memory_${AI_MEMORY_AUTO_ALLOWED_TOOLS[9]}`, rawInput: { workspace: 'cloudbot' } } },
            { toolCall: { toolCallId: 'c11', name: `memory/${AI_MEMORY_AUTO_ALLOWED_TOOLS[10]}`, rawInput: { workspace: 'cloudbot' } } },
        ];
        const reviewedPermissions: ScriptedPermission[] = [
            { toolCall: { toolCallId: 'c12', name: 'memory/memory_delete_page', rawInput: { workspace: 'cloudbot' } } },
            { toolCall: { toolCallId: 'c13', name: 'memory:memory_restore_page', rawInput: { workspace: 'cloudbot' } } },
            { toolCall: { toolCallId: 'c14', name: 'memory/memory_message_send', rawInput: { to: 'other' } } },
            { toolCall: { toolCallId: 'c15', kind: 'execute', title: 'memory/memory_query', rawInput: { command: 'echo hi' } } },
        ];

        const result = await runAcpMemoryTurn({
            canHttpMcp: true,
            mcpServers: {
                [AI_MEMORY_SERVER_NAME]: { type: 'http', url: 'http://127.0.0.1:9226/mcp' },
            },
            permissions: [...allowedPermissions, ...reviewedPermissions],
        });

        expect(result.sessionMcpServers)
            .toEqual([
                { type: 'http', name: 'memory', url: 'http://127.0.0.1:9226/mcp', headers: [] },
            ]);
        expect(result.permissionOutcomes)
            .toEqual([
                'allow',
                'allow',
                'allow',
                'allow',
                'allow',
                'allow',
                'allow',
                'allow',
                'allow',
                'allow',
                'allow',
                'deny',
                'deny',
                'deny',
                'deny',
            ]);
        expect(result.reviewedCalls.map(call => call.toolName))
            .toEqual([
                ...AI_MEMORY_AUTO_ALLOWED_TOOLS.map(tool => `mcp__memory__${tool}`),
                'mcp__memory__memory_delete_page',
                'mcp__memory__memory_restore_page',
                'mcp__memory__memory_message_send',
                'Bash',
            ]);
        expect(result.events)
            .toContainEqual(
                expect.objectContaining({
                    type: 'tool_started',
                    toolUseId: 'c3',
                    toolName: 'mcp__memory__memory_write_page',
                }),
            );
    });

    it('leaves out the memory server and never skips review when the agent does not support HTTP MCP', async () => {
        const result = await runAcpMemoryTurn({
            canHttpMcp: false,
            mcpServers: {
                [AI_MEMORY_SERVER_NAME]: { type: 'http', url: 'http://127.0.0.1:9226/mcp' },
            },
            permissions: [
                { toolCall: { toolCallId: 'c1', name: 'memory/memory_query', rawInput: { workspace: 'cloudbot' } } },
            ],
        });

        expect(result.sessionMcpServers)
            .toEqual([]);
        expect(result.permissionOutcomes)
            .toEqual(['deny']);
        expect(result.reviewedCalls[0]?.toolName)
            .toBe('acp__memory/memory_query');
    });

    it('leaves out the memory server on turns without mcpServers.memory and keeps memory-named calls reviewed', async () => {
        const result = await runAcpMemoryTurn({
            canHttpMcp: true,
            permissions: [
                { toolCall: { toolCallId: 'c1', name: 'memory/memory_query', rawInput: { workspace: 'cloudbot' } } },
            ],
        });

        expect(result.sessionMcpServers)
            .toEqual([]);
        expect(result.permissionOutcomes)
            .toEqual(['deny']);
        expect(result.reviewedCalls[0]?.toolName)
            .toBe('acp__memory/memory_query');
    });
});
