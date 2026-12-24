import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { CODEX_LOCKED_CONFIG } from './codexProtocol.ts';
import { CLAUDE_AUTO_COMPACT_WINDOW, COMPACT_AT_TOKENS, compactionLimitForProvider, effectiveContextWindow } from './compactionLimits.ts';

describe('compactionLimits', () => {
    it('targets 400,000 tokens and includes the 33,000-token Claude reserve', () => {
        expect(COMPACT_AT_TOKENS)
            .toBe(400_000);
        expect(CLAUDE_AUTO_COMPACT_WINDOW)
            .toBe(433_000);
    });

    it('locks the Codex auto-compact token limit and agy override to COMPACT_AT_TOKENS', () => {
        expect(CODEX_LOCKED_CONFIG)
            .toContain(`model_auto_compact_token_limit=${String(COMPACT_AT_TOKENS)}`);

        const providerScript = readFileSync(join(process.cwd(), 'docker/cloudbot-provider'), 'utf8');

        expect(providerScript)
            .toContain(`AGY_CLI_AUTO_COMPACT_OVERRIDE=${String(COMPACT_AT_TOKENS)}`);
    });

    it('returns the smaller of the real model window and the configured compaction limit', () => {
        expect(effectiveContextWindow(1_000_000, COMPACT_AT_TOKENS))
            .toBe(COMPACT_AT_TOKENS);
        expect(effectiveContextWindow(200_000, COMPACT_AT_TOKENS))
            .toBe(200_000);
        expect(effectiveContextWindow(1_000_000, undefined))
            .toBe(1_000_000);
        expect(effectiveContextWindow(undefined, COMPACT_AT_TOKENS))
            .toBeUndefined();
        expect(effectiveContextWindow(0, COMPACT_AT_TOKENS))
            .toBeUndefined();
    });

    it('maps providers with enforced CloudBot compaction limits without inventing limits for other CLIs', () => {
        expect(compactionLimitForProvider('claude'))
            .toBe(COMPACT_AT_TOKENS);
        expect(compactionLimitForProvider('chatgpt'))
            .toBe(COMPACT_AT_TOKENS);
        expect(compactionLimitForProvider('gemini'))
            .toBeUndefined();
        expect(compactionLimitForProvider('grok'))
            .toBeUndefined();
        expect(compactionLimitForProvider('copilot'))
            .toBeUndefined();
    });
});
