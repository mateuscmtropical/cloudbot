import { describe, expect, it, vi } from 'vitest';

import { getClaudeModelCatalog } from './getClaudeModelCatalog.ts';

const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];

function answerWith(models: unknown): string {
    return `${JSON.stringify({ type: 'system' })}\n${JSON.stringify({ type: 'control_response', response: { subtype: 'success', response: { models } } })}\n`;
}

describe('getClaudeModelCatalog', () => {
    it('asks the CLI for its models without a prompt and offers each one with its own levels', async () => {
        const runCommand = vi.fn(() => Promise.resolve(answerWith([
            { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)', supportedEffortLevels: LEVELS },
            { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', supportedEffortLevels: LEVELS },
            { value: 'claude-haiku-4-5-20251001', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5' },
            { value: 'newalias', resolvedModel: 'claude-newalias-1', displayName: 'Newalias 1', supportedEffortLevels: ['low', 'huge'] },
            { value: 'something else', displayName: 'Broken' },
        ])));
        const catalog = await getClaudeModelCatalog({ claudePath: 'claude', configDir: '/data/claude-config', runCommand });

        expect(catalog)
            .toEqual({
                models: [
                    { id: 'opus', label: 'Opus 5.5', efforts: LEVELS },
                    { id: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5', efforts: [] },
                    { id: 'claude-newalias-1', label: 'Newalias 1', efforts: ['low'] },
                ],
                defaultModel: null,
                defaultEffort: null,
                commands: [],
            });
        expect(runCommand)
            .toHaveBeenCalledWith('claude', expect.arrayContaining(['--input-format', 'stream-json']), expect.objectContaining({ CLAUDE_CONFIG_DIR: '/data/claude-config' }), '{"type":"control_request","request_id":"models","request":{"subtype":"initialize"}}\n');
    });

    it('gives no list when the CLI answers without models', async () => {
        const runCommand = (): Promise<string> => Promise.resolve('not json\n');

        expect(await getClaudeModelCatalog({ claudePath: 'claude', runCommand }))
            .toBeUndefined();
    });

    it('fails when the CLI is missing', async () => {
        await expect(getClaudeModelCatalog({ claudePath: '/missing/claude-for-test' })).rejects.toThrow('Could not read the Claude models.');
    });
});
