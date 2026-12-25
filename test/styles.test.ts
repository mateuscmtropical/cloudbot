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

    it('uses the composer insets for a single usage row at every width', () => {
        expect(stylesheet)
            .toMatch(/\.composer\s*\{[^}]*margin:[^;]*var\(--composer-inset\);?/);
        expect(stylesheet)
            .toMatch(/\.usage-strip\s*\{[^}]*flex-wrap:\s*nowrap;[^}]*align-self:\s*stretch;[^}]*margin:\s*0\s+var\(--composer-inset\)/);
        expect(stylesheet)
            .toMatch(/\.usage-strip-reading\s*\{[^}]*white-space:\s*nowrap;/);
    });

    it('animates the bot list floating bubbles with staggered open and close delays and respects reduced motion', () => {
        expect(stylesheet)
            .toMatch(/\.bot-list-fab\s*\{[^}]*bottom:\s*calc\(100%\s*\+\s*var\(--space-2\)\);/);
        expect(stylesheet)
            .toMatch(/\.bot-list-fab-bubble\s*\{[^}]*--fab-close-index/);
        expect(stylesheet)
            .toMatch(/\.bot-list-fab\[data-open='true'\]\s+\.bot-list-fab-bubble\s*\{[^}]*--fab-open-index/);
        expect(stylesheet)
            .toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.bot-list-fab-bubble/);
    });
});
