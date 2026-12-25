import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const stylesheet = readFileSync(new URL('../src/web/styles.css', import.meta.url), 'utf8');

describe('web stylesheet layout rules', () => {
    it('closes every block in the real stylesheet', () => {
        const withoutComments = stylesheet.replace(/\/\*[\s\S]*?\*\//g, '');
        const openCount = withoutComments.split('{').length - 1;
        const closeCount = withoutComments.split('}').length - 1;

        expect(closeCount)
            .toBe(openCount);
    });

    it('keeps the usage strip on one line with compact sizing for narrow screens', () => {
        expect(stylesheet)
            .toMatch(/\.usage-strip\s*\{[^}]*flex-wrap:\s*nowrap;/);
        expect(stylesheet)
            .toMatch(/@media\s*\(max-width:\s*420px\)\s*\{\s*\.usage-strip\s*\{[^}]*font-size:\s*0\.625rem;/);
        expect(stylesheet)
            .toMatch(/\.usage-strip-limit\s*\{[^}]*flex:\s*0\s+0\s+auto;/);
    });
});
