import { describe, expect, it, vi } from 'vitest';

import {
    buildCompactionHookBatch,
    buildIngestKey,
    buildSessionEndHookBatch,
    buildTurnHookBatch,
    extractRelativeFilePath,
    mapProviderToAiMemoryAgent,
    sendHookBatch,
} from './MemoryCapture.ts';
import { REDACTED_MARKER, SENSITIVE_OUTPUT_OMITTED } from './memorySecretFilter.ts';

describe('MemoryCapture', () => {
    it('maps every CloudBot provider to a stable ai-memory agent name', () => {
        expect(mapProviderToAiMemoryAgent('claude'))
            .toBe('claude-code');
        expect(mapProviderToAiMemoryAgent('chatgpt'))
            .toBe('codex');
        expect(mapProviderToAiMemoryAgent('gemini'))
            .toBe('antigravity-cli');
        expect(mapProviderToAiMemoryAgent('copilot'))
            .toBe('copilot-cli');
        expect(mapProviderToAiMemoryAgent('opencode'))
            .toBe('opencode');
        expect(mapProviderToAiMemoryAgent('mistral'))
            .toBe('other');
    });

    it('builds deterministic 32-char hex ingest keys', () => {
        const first = buildIngestKey(['stop', 'bot-1', 'sess-1', 'turn-1']);
        const second = buildIngestKey(['stop', 'bot-1', 'sess-1', 'turn-1']);
        const different = buildIngestKey(['stop', 'bot-1', 'sess-1', 'turn-2']);

        expect(first)
            .toBe(second);
        expect(first)
            .not.toBe(different);
        expect(first)
            .toMatch(/^[0-9a-f]{32}$/);
    });

    it('extracts safe workspace-relative file paths and blocks traversal or sensitive files', () => {
        expect(extractRelativeFilePath('Edit', { file_path: '/work/repo/src/app.ts' }, '/work/repo'))
            .toBe('src/app.ts');
        expect(extractRelativeFilePath('Read', { path: 'docs/README.md' }, '/work/repo'))
            .toBe('docs/README.md');
        expect(extractRelativeFilePath('Read', { file_path: '/etc/passwd' }, '/work/repo'))
            .toBeUndefined();
        expect(extractRelativeFilePath('Read', { file_path: '../secret.txt' }, '/work/repo'))
            .toBeUndefined();
        expect(extractRelativeFilePath('Read', { file_path: '/work/repo/.env' }, '/work/repo'))
            .toBeUndefined();
        expect(extractRelativeFilePath('Bash', { command: 'ls' }, '/work/repo'))
            .toBeUndefined();
    });

    it('builds sanitized turn lifecycle batches with file hints, lineage and secret filtering', () => {
        const items = buildTurnHookBatch({
            projectId: 'bot-1',
            chatId: 'chat:main',
            provider: 'claude',
            sessionId: 'sess-1',
            workspaceDir: '/work/repo',
            turnId: 'turn-1',
            isNewSession: true,
            model: 'claude-sonnet-4-6',
            prompt: '⟦from: Owner⟧\nFix the login bug with token ghp_1234567890abcdefghijklmnop removed.',
            assistantText: 'Updated src/auth.ts and verified tests.',
            toolCalls: [
                {
                    toolUseId: 't1',
                    toolName: 'Edit',
                    input: { file_path: '/work/repo/src/auth.ts' },
                    output: 'Edited successfully',
                    isError: false,
                },
                {
                    toolUseId: 't2',
                    toolName: 'mcp__memory__memory_write_page',
                    input: { path: 'notes/a.md' },
                    output: 'saved',
                    isError: false,
                },
                {
                    toolUseId: 't3',
                    toolName: 'mcp__cloudbot__request_secret',
                    input: { name: 'TOKEN' },
                    output: 'ok',
                    isError: false,
                },
                {
                    toolUseId: 't4',
                    toolName: 'Bash',
                    input: { command: 'curl http://localhost/status' },
                    output: 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123456',
                    isError: true,
                },
            ],
            isAutomation: false,
        });

        expect(items.map(item => new URL(`http://127.0.0.1${item.url}`).searchParams.get('event')))
            .toEqual(['session-start', 'user-prompt-submit', 'post-tool-use', 'PostToolUseFailure', 'stop']);

        const promptItem = items[1]!;

        expect(promptItem.body.prompt)
            .toContain(REDACTED_MARKER);
        expect(String(promptItem.body.prompt))
            .not.toContain('ghp_1234567890abcdefghijklmnop');
        expect(String(promptItem.body.prompt))
            .not.toContain('⟦from:');

        const editItem = items[2]!;

        expect(editItem.body._ai_memory_file)
            .toEqual({ version: 1, path: 'src/auth.ts' });

        const failedBashItem = items[3]!;

        expect(failedBashItem.body.error)
            .toBe(SENSITIVE_OUTPUT_OMITTED);

        const stopItem = items[4]!;
        const stopParams = new URL(`http://127.0.0.1${stopItem.url}`).searchParams;

        expect(stopParams.has('capture_assistant'))
            .toBe(false);
        expect(stopParams.get('lineage'))
            .toBe('chat:main');
        expect(stopItem.body._ai_memory_assistant)
            .toBeUndefined();
    });

    it('tags automation turns with session_origin=automation and auto_handoff=0', () => {
        const items = buildTurnHookBatch({
            projectId: 'bot-1',
            chatId: 'bot-1',
            provider: 'chatgpt',
            sessionId: 'thread-9',
            workspaceDir: '/work',
            turnId: 'turn-2',
            isNewSession: false,
            prompt: 'Run nightly check',
            assistantText: 'All clear.',
            toolCalls: [],
            isAutomation: true,
        });

        expect(items)
            .toHaveLength(2);
        items.forEach((item) => {
            const params = new URL(`http://127.0.0.1${item.url}`).searchParams;

            expect(params.get('session_origin'))
                .toBe('automation');
            expect(params.get('auto_handoff'))
                .toBe('0');
        });
    });

    it('builds compaction and session-end hook batches with deterministic ingest keys and lineage', () => {
        const compaction = buildCompactionHookBatch({
            projectId: 'bot-1',
            chatId: 'chat-1',
            provider: 'claude',
            sessionId: 'sess-5',
            workspaceDir: '/work',
            compactionId: 'cmp-1',
            summary: 'Compacted discussion about API routes.',
        });

        expect(compaction.map(item => new URL(`http://127.0.0.1${item.url}`).searchParams.get('event')))
            .toEqual(['pre-compact', 'post-compaction']);
        expect(compaction[1]?.body.summary)
            .toBe('Compacted discussion about API routes.');

        const sessionEnd = buildSessionEndHookBatch({
            projectId: 'bot-1',
            chatId: 'chat-1',
            provider: 'gemini',
            sessionId: 'conv-3',
            workspaceDir: '/work',
            endId: 'end-1',
            reason: 'provider_switch',
        });

        expect(sessionEnd)
            .toHaveLength(1);
        const endParams = new URL(`http://127.0.0.1${sessionEnd[0]!.url}`).searchParams;

        expect(endParams.get('event'))
            .toBe('session-end');
        expect(endParams.get('agent'))
            .toBe('antigravity-cli');
        expect(endParams.get('lineage'))
            .toBe('chat-1');
        expect(sessionEnd[0]?.body.reason)
            .toBe('provider_switch');
    });

    it('posts batches strictly on loopback and degrades cleanly when offline', async () => {
        const fetchMock = vi.fn<typeof fetch>()
            .mockResolvedValue(new Response(JSON.stringify({ accepted: 1, results: [] }), { status: 200 }));
        const items = buildSessionEndHookBatch({
            projectId: 'bot-1',
            chatId: 'chat-1',
            provider: 'claude',
            sessionId: 'sess-1',
            workspaceDir: '/work',
            endId: 'end-1',
            reason: 'clear',
        });

        const sent = await sendHookBatch({
            baseUrl: 'http://127.0.0.1:9226',
            items,
            fetchFunction: fetchMock,
        });

        expect(sent)
            .toBe(true);
        expect(fetchMock)
            .toHaveBeenCalledTimes(1);
        const [requestUrl, requestInit] = fetchMock.mock.calls[0]!;

        expect(requestUrl)
            .toBe('http://127.0.0.1:9226/hook/batch');
        expect(requestInit?.method)
            .toBe('POST');
        expect(requestInit?.headers)
            .toEqual({
                'content-type': 'application/json',
                'x-ai-memory-client': 'cloudbot',
            });

        const rejectedRemote = await sendHookBatch({
            baseUrl: 'https://example.com',
            items,
            fetchFunction: fetchMock,
        });

        expect(rejectedRemote)
            .toBe(false);

        const failingFetch = vi.fn<typeof fetch>()
            .mockRejectedValue(new Error('ECONNREFUSED'));

        expect(await sendHookBatch({ baseUrl: 'http://127.0.0.1:9226', items, fetchFunction: failingFetch }))
            .toBe(false);
    });

    it('keeps assistant excerpt capture when a turn calls ai-memory tools or runs 40 clean tools, and drops it after browsing helper', () => {
        const withMemoryCall = buildTurnHookBatch({
            projectId: 'bot-1',
            chatId: 'chat-1',
            provider: 'claude',
            sessionId: 'sess-mem',
            workspaceDir: '/work',
            turnId: 'turn-mem',
            isNewSession: false,
            prompt: 'Save our decision.',
            assistantText: 'Saved the rollout decision to memory.',
            toolCalls: [{
                toolUseId: 'tu-mem-1',
                toolName: 'mcp__memory__memory_write_page',
                input: { path: 'decisions/rollout.md', body: '# Rollout' },
                output: '{"ok":true}',
                isError: false,
            }],
            isAutomation: false,
        });
        const memStop = withMemoryCall.find(item => new URL(`http://127.0.0.1${item.url}`).searchParams.get('event') === 'stop');

        expect(withMemoryCall.some(item => new URL(`http://127.0.0.1${item.url}`).searchParams.get('event') === 'post-tool-use'))
            .toBe(false);
        expect(memStop?.body._ai_memory_assistant)
            .toEqual({ version: 1, excerpt: 'Saved the rollout decision to memory.' });

        const exactlyForty = buildTurnHookBatch({
            projectId: 'bot-1',
            chatId: 'chat-1',
            provider: 'claude',
            sessionId: 'sess-40',
            workspaceDir: '/work',
            turnId: 'turn-40',
            isNewSession: false,
            prompt: 'Run checks.',
            assistantText: 'All forty checks passed.',
            toolCalls: Array.from({ length: 40 }, (_, index) => ({
                toolUseId: `tu-${String(index)}`,
                toolName: 'Read',
                input: { file_path: `/work/f${String(index)}.ts` },
                output: 'ok',
                isError: false,
            })),
            isAutomation: false,
        });
        const fortyStop = exactlyForty.find(item => new URL(`http://127.0.0.1${item.url}`).searchParams.get('event') === 'stop');

        expect(fortyStop?.body._ai_memory_assistant)
            .toEqual({ version: 1, excerpt: 'All forty checks passed.' });

        const withBrowsingHelper = buildTurnHookBatch({
            projectId: 'bot-1',
            chatId: 'chat-1',
            provider: 'claude',
            sessionId: 'sess-browse',
            workspaceDir: '/work',
            turnId: 'turn-browse',
            isNewSession: false,
            prompt: 'Check the portal.',
            assistantText: 'Your private balance is shown.',
            toolCalls: [{
                toolUseId: 'tu-browse-1',
                toolName: 'mcp__cloudbot__helper_run',
                input: { helper: 'browsing', task: 'check portal' },
                output: 'Private portal content',
                isError: false,
            }],
            isAutomation: false,
        });
        const browseStop = withBrowsingHelper.find(item => new URL(`http://127.0.0.1${item.url}`).searchParams.get('event') === 'stop');

        expect(withBrowsingHelper.some(item => new URL(`http://127.0.0.1${item.url}`).searchParams.get('event') === 'post-tool-use'))
            .toBe(false);
        expect(browseStop?.body._ai_memory_assistant)
            .toBeUndefined();
    });
});
