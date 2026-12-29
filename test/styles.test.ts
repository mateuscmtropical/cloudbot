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

    it('centers the usage row within the composer insets and wraps with clear gaps on narrow screens', () => {
        expect(stylesheet)
            .toMatch(/\.composer\s*\{[^}]*margin:[^;]*var\(--composer-inset\);?/);
        expect(stylesheet)
            .toMatch(/\.usage-strip\s*\{[^}]*flex-wrap:\s*nowrap;[^}]*align-self:\s*center;[^}]*justify-content:\s*center;[^}]*margin:\s*0\s+var\(--composer-inset\)/);
        expect(stylesheet)
            .toMatch(/@container\s*\(max-width:\s*440px\)\s*\{\s*\.usage-strip\s*\{[^}]*flex-wrap:\s*wrap;[^}]*gap:\s*var\(--space-1\)\s+var\(--space-3\)/);
        expect(stylesheet)
            .toMatch(/\.usage-strip-reading\s*\{[^}]*white-space:\s*nowrap;/);
    });

    it('widens the settings panel and inverts provider action icons on mobile sheets', () => {
        expect(stylesheet)
            .toMatch(/\.popover-menu-anchor\.is-panel\s+\.popover-menu-popover\s*\{[^}]*width:\s*380px;/);
        expect(stylesheet)
            .toMatch(/@media\s*\(max-width:\s*720px\)\s*\{\s*\.provider-action-group\s*\{[^}]*flex-direction:\s*row-reverse;/);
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
