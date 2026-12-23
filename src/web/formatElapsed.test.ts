import { describe, expect, it } from 'vitest';

import { formatElapsed } from './formatElapsed.ts';

describe('formatElapsed', () => {
    it.each([
        [-4000, '0s'],
        [5900, '5s'],
        [65_000, '1m 05s'],
        [2 * 3600_000 + 3 * 60_000, '2h 03m'],
    ])('shows %d ms as %s', (elapsedMs, text) => {
        expect(formatElapsed(elapsedMs))
            .toBe(text);
    });
});
