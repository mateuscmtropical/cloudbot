import { describe, expect, it, vi } from 'vitest';

import { getClaudeUsageData, getClaudeUsageText } from './getClaudeUsage.ts';

describe('getClaudeUsageText', () => {
    it('runs the local usage command with the bot config folder and returns its text', async () => {
        const runCommand = vi.fn()
            .mockResolvedValue(JSON.stringify({ type: 'result', result: 'Current session: 25% used' }));

        const text = await getClaudeUsageText({ claudePath: 'claude', configDir: '/data/claude-config', runCommand });

        expect(text)
            .toBe('Current session: 25% used');
        expect(runCommand.mock.calls[0]?.[1])
            .toEqual(['-p', '/usage', '--output-format', 'json', '--no-session-persistence', '--strict-mcp-config', '--setting-sources', '']);
        expect(runCommand.mock.calls[0]?.[2])
            .toMatchObject({ CLAUDE_CONFIG_DIR: '/data/claude-config' });
    });

    it('returns no text when the answer has no result', async () => {
        const runCommand = vi.fn()
            .mockResolvedValue('{"type":"result"}');

        expect(await getClaudeUsageText({ claudePath: 'claude', runCommand }))
            .toBe('');
    });

    it('fails when the CLI is missing', async () => {
        await expect(getClaudeUsageText({ claudePath: '/missing/claude-for-test' })).rejects.toThrow('Could not read the Claude usage.');
    });
});

describe('getClaudeUsageData', () => {
    it('asks the CLI for the usage as data and starts no turn', async () => {
        const usage = { rate_limits: { limits: [] } };
        const runCommand = vi.fn(() => Promise.resolve(`not json\n${JSON.stringify({ type: 'control_response', response: { subtype: 'success', response: usage } })}\n`));

        expect(await getClaudeUsageData({ claudePath: 'claude', configDir: '/data/claude-config', runCommand }))
            .toEqual(usage);
        expect(runCommand)
            .toHaveBeenCalledWith('claude', expect.arrayContaining(['--input-format', 'stream-json']), expect.objectContaining({ CLAUDE_CONFIG_DIR: '/data/claude-config' }), '{"type":"control_request","request_id":"usage","request":{"subtype":"get_usage","skip_behaviors":true}}\n');
    });

    it('gives nothing when the CLI does not know the request', async () => {
        const refusal = { type: 'control_response', response: { subtype: 'error', error: 'Unsupported control request subtype' } };

        expect(await getClaudeUsageData({ claudePath: 'claude', runCommand: () => Promise.resolve(JSON.stringify(refusal)) }))
            .toEqual({});
    });
});
