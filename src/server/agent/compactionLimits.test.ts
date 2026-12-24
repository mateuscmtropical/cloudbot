import { describe, expect, it } from 'vitest';

import { CODEX_LOCKED_CONFIG } from './codexProtocol.ts';
import { CLAUDE_AUTO_COMPACT_WINDOW, COMPACT_AT_TOKENS } from './compactionLimits.ts';

describe('compactionLimits', () => {
    it('targets 400,000 tokens and includes the 33,000-token Claude reserve', () => {
        expect(COMPACT_AT_TOKENS)
            .toBe(400_000);
        expect(CLAUDE_AUTO_COMPACT_WINDOW)
            .toBe(433_000);
    });

    it('locks the Codex auto-compact token limit to COMPACT_AT_TOKENS', () => {
        expect(CODEX_LOCKED_CONFIG)
            .toContain(`model_auto_compact_token_limit=${String(COMPACT_AT_TOKENS)}`);
    });
});
