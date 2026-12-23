import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildCliArguments } from './ClaudeCliEngine.ts';
import type { ToolCallDecision, TurnRequest } from './AgentRunner.ts';
import { APPROVE_TOOL_NAME, startLoopbackToolServer } from './createLoopbackToolServer.ts';
import type { LoopbackToolServer } from './createLoopbackToolServer.ts';
import { PROFILE_SERVER_NAME } from './createProfileToolServer.ts';

const APPROVE_TOOL_FULL_NAME = `mcp__${PROFILE_SERVER_NAME}__${APPROVE_TOOL_NAME}`;

interface SettingsJson {
    permissions: { ask: string[] };
    hooks: {
        PreToolUse: Array<{
            matcher: string;
            hooks: Array<{ type: string; command: string }>;
        }>;
    };
}

function minimalRequest(overrides: { disallowedTools?: string[] } = {}): TurnRequest {
    return {
        botId: 'bot-1',
        prompt: 'hello',
        workspaceDir: '/tmp/workspace',
        abortSignal: new AbortController().signal,
        ...overrides,
    };
}

async function callApprove(
    mcpUrl: string,
    token: string,
    args: { tool_name: string; input: Record<string, unknown>; tool_use_id: string },
): Promise<{ behavior: string; message?: string }> {
    const response = await fetch(mcpUrl, {
        method: 'POST',
        headers: {
            'authorization': `Bearer ${token}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: APPROVE_TOOL_NAME, arguments: args },
        }),
    });
    const body = (await response.json()) as { result: { content: Array<{ text: string }> } };
    const first = body.result.content[0];

    if (first === undefined) {
        throw new Error('Expected a text decision from the approve tool.');
    }

    return JSON.parse(first.text) as { behavior: string; message?: string };
}

describe('Claude open built-in tools', () => {
    let loopback: LoopbackToolServer | undefined;

    afterEach(async () => {
        if (loopback !== undefined) {
            await loopback.close();
            loopback = undefined;
        }
    });

    it('omits --tools while keeping the internal prompt tool and owner blocks disallowed', () => {
        const args = buildCliArguments(
            minimalRequest({ disallowedTools: ['Bash(rm:*)', 'CronCreate'] }),
            { mcpConfigPath: '/tmp/mcp.json', settingsPath: '/tmp/settings.json' },
        );

        expect(args)
            .not.toContain('--tools');
        expect(args)
            .toContain('--setting-sources');
        expect(args)
            .toContain('--permission-prompt-tool');

        const disallowedIndex = args.indexOf('--disallowedTools');

        expect(args.slice(disallowedIndex + 1))
            .toEqual([APPROVE_TOOL_FULL_NAME, 'Bash(rm:*)', 'CronCreate']);
    });

    it('writes a PreToolUse ask hook for all tools and reviews newly opened and future built-ins', async () => {
        loopback = await startLoopbackToolServer(PROFILE_SERVER_NAME);
        const reviewToolCall = vi.fn((): Promise<ToolCallDecision> => Promise.resolve({ isAllowed: true }));
        const turn = loopback.grantTurn({
            tools: [],
            reviewToolCall,
            disallowedTools: ['CronCreate'],
        });

        try {
            const settings = JSON.parse(readFileSync(turn.settingsPath, 'utf8')) as SettingsJson;
            const entry = settings.hooks.PreToolUse[0];
            const hook = entry?.hooks[0];

            expect(entry?.matcher)
                .toBe('.*');
            expect(hook?.type)
                .toBe('command');

            if (process.platform !== 'win32' && hook !== undefined) {
                const stdout = execFileSync('sh', ['-c', hook.command], {
                    input: JSON.stringify({ tool_name: 'FutureCliTool', tool_input: {} }),
                    encoding: 'utf8',
                });

                expect(JSON.parse(stdout))
                    .toEqual({
                        hookSpecificOutput: {
                            hookEventName: 'PreToolUse',
                            permissionDecision: 'ask',
                        },
                    });
            }

            turn.noteToolUse('call-notebook', 'NotebookEdit', { notebook_path: 'a.ipynb' });
            const notebookDecision = await callApprove(turn.mcpUrl, turn.token, {
                tool_name: 'NotebookEdit',
                input: { notebook_path: 'a.ipynb' },
                tool_use_id: 'call-notebook',
            });

            expect(notebookDecision.behavior)
                .toBe('allow');

            turn.noteToolUse('call-future', 'FutureCliTool', { flag: true });
            const futureDecision = await callApprove(turn.mcpUrl, turn.token, {
                tool_name: 'FutureCliTool',
                input: { flag: true },
                tool_use_id: 'call-future',
            });

            expect(futureDecision.behavior)
                .toBe('allow');
            expect(reviewToolCall)
                .toHaveBeenCalledWith({ toolName: 'NotebookEdit', input: { notebook_path: 'a.ipynb' } }, expect.any(AbortSignal));
            expect(reviewToolCall)
                .toHaveBeenCalledWith({ toolName: 'FutureCliTool', input: { flag: true } }, expect.any(AbortSignal));

            turn.noteToolUse('call-blocked', 'CronCreate', { schedule: '* * * * *' });
            const blockedDecision = await callApprove(turn.mcpUrl, turn.token, {
                tool_name: 'CronCreate',
                input: { schedule: '* * * * *' },
                tool_use_id: 'call-blocked',
            });

            expect(blockedDecision.behavior)
                .toBe('deny');
        } finally {
            turn.release();
        }
    });
});
