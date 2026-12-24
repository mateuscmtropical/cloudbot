import { describe, expect, it } from 'vitest';

import { formatTokenCount } from './formatTokens.ts';

describe('formatTokenCount', () => {
    it('formats small counts directly and compacts thousands and millions', () => {
        expect(formatTokenCount(0))
            .toBe('0');
        expect(formatTokenCount(850))
            .toBe('850');
        expect(formatTokenCount(4_600))
            .toBe('4.6k');
        expect(formatTokenCount(42_000))
            .toBe('42k');
        expect(formatTokenCount(200_000))
            .toBe('200k');
        expect(formatTokenCount(1_000_000))
            .toBe('1M');
        expect(formatTokenCount(1_250_000))
            .toBe('1.3M');
    });
});
