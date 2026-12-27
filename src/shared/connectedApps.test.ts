import { describe, expect, it } from 'vitest';

import { buildAccountAppName, normalizeAccountLabel } from './connectedApps.ts';

describe('connectedApps multi-account helpers', () => {
    it('normalizes account labels by collapsing whitespace and stripping control characters', () => {
        expect(normalizeAccountLabel('  Work\t\nAccount  '))
            .toBe('Work Account');
        expect(normalizeAccountLabel('   '))
            .toBeUndefined();
        expect(normalizeAccountLabel(undefined))
            .toBeUndefined();
    });

    it('builds unique MCP-safe server names under 31 characters', () => {
        expect(buildAccountAppName('google-colab', 'Trabalho', ['google-colab']))
            .toBe('google-colab-trabalho');
        expect(buildAccountAppName('google-colab', 'Trabalho', ['google-colab', 'google-colab-trabalho']))
            .toBe('google-colab-trabalho-2');
        expect(buildAccountAppName('google-calendar', 'Minha Conta Muito Longa de Trabalho', ['google-calendar']).length)
            .toBeLessThanOrEqual(31);
        expect(buildAccountAppName('google-colab', undefined, ['google-colab']))
            .toBe('google-colab-2');
    });
});
