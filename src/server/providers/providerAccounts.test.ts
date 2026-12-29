import { describe, expect, it } from 'vitest';

import {
    accountApiKeySecretName,
    acpAccountHomeDir,
    baseProviderOf,
    buildProviderAccountId,
    claudeAccountConfigDir,
    codexAccountHomeDir,
    fallbackProviderAccountLabel,
    formatProviderAccountLabel,
    isPrimaryProviderAccount,
    isProviderAccountId,
    isValidAccountSlug,
    nextProviderAccountId,
    parseProviderAccountId,
    slugifyProviderAccountLabel,
} from './providerAccounts.ts';

describe('providerAccounts', () => {
    it('parses primary and additional provider account ids safely', () => {
        expect(parseProviderAccountId('claude'))
            .toEqual({ id: 'claude', provider: 'claude', accountSlug: undefined, isPrimary: true });
        expect(parseProviderAccountId('claude--work'))
            .toEqual({ id: 'claude--work', provider: 'claude', accountSlug: 'work', isPrimary: false });
        expect(parseProviderAccountId('gemini--colab-pro'))
            .toEqual({ id: 'gemini--colab-pro', provider: 'gemini', accountSlug: 'colab-pro', isPrimary: false });

        expect(parseProviderAccountId('unknown--work'))
            .toBeUndefined();
        expect(parseProviderAccountId('claude--bad--slug'))
            .toBeUndefined();
        expect(parseProviderAccountId('claude--../escape'))
            .toBeUndefined();
        expect(parseProviderAccountId('claude--UPPER'))
            .toBeUndefined();
        expect(isProviderAccountId('chatgpt--team'))
            .toBe(true);
        expect(isProviderAccountId('chatgpt--'))
            .toBe(false);
        expect(baseProviderOf('gemini--lab'))
            .toBe('gemini');
        expect(isPrimaryProviderAccount('claude'))
            .toBe(true);
        expect(isPrimaryProviderAccount('claude--work'))
            .toBe(false);
    });

    it('rejects unsafe account slugs when building ids or directories', () => {
        expect(isValidAccountSlug('work-2'))
            .toBe(true);
        expect(isValidAccountSlug('a--b'))
            .toBe(false);
        expect(isValidAccountSlug('../etc'))
            .toBe(false);
        expect(() => buildProviderAccountId('claude', '../etc'))
            .toThrow('Invalid provider account slug.');
        expect(() => claudeAccountConfigDir('/data', 'bot', '../etc'))
            .toThrow('Invalid provider account slug.');
        expect(() => codexAccountHomeDir('/data', 'bad--slug', false))
            .toThrow('Invalid provider account slug.');
        expect(() => acpAccountHomeDir('/data', 'gemini', '/abs'))
            .toThrow('Invalid provider account slug.');
    });

    it('slugifies labels and avoids collisions with existing account ids', () => {
        expect(slugifyProviderAccountLabel('  Trabalho & Café!  '))
            .toBe('trabalho-cafe');
        expect(slugifyProviderAccountLabel('!!!'))
            .toBe('account');

        expect(nextProviderAccountId('claude', 'Work', ['claude']))
            .toBe('claude--work');
        expect(nextProviderAccountId('claude', 'Work', ['claude', 'claude--work']))
            .toBe('claude--work-2');
        expect(nextProviderAccountId('claude', 'Work', ['claude', 'claude--work', 'claude--work-2']))
            .toBe('claude--work-3');
    });

    it('formats account labels and isolated vault secret names while preserving legacy defaults', () => {
        expect(formatProviderAccountLabel('claude', undefined))
            .toBe('Claude');
        expect(formatProviderAccountLabel('claude', 'Work'))
            .toBe('Claude (Work)');
        expect(fallbackProviderAccountLabel('gemini--colab-pro'))
            .toBe('Gemini (colab-pro)');

        expect(accountApiKeySecretName('ANTHROPIC_API_KEY', 'claude'))
            .toBe('ANTHROPIC_API_KEY');
        expect(accountApiKeySecretName('ANTHROPIC_API_KEY', 'claude--work-2'))
            .toBe('ANTHROPIC_API_KEY__WORK_2');
    });

    it('preserves legacy primary credential directories and isolates additional accounts', () => {
        expect(claudeAccountConfigDir('/var/data', 'bot', undefined))
            .toBeUndefined();
        expect(claudeAccountConfigDir('/var/data', 'bot', 'work'))
            .toBe('/home/bot/.cloudbot-claude-work');
        expect(claudeAccountConfigDir('/var/data', undefined, undefined))
            .toBe('/var/data/claude-config');
        expect(claudeAccountConfigDir('/var/data', undefined, 'work'))
            .toBe('/var/data/claude-accounts/work');

        expect(codexAccountHomeDir('/var/data', undefined, false))
            .toBe('/var/data/codex/home');
        expect(codexAccountHomeDir('/var/data', 'work', false))
            .toBe('/var/data/codex/accounts/work/home');
        expect(codexAccountHomeDir('/var/data', 'work', true))
            .toBe('/var/data/codex/accounts/work/key-home');

        expect(acpAccountHomeDir('/var/data', 'gemini', undefined))
            .toBe('/var/data/providers/gemini/home');
        expect(acpAccountHomeDir('/var/data', 'gemini', 'colab'))
            .toBe('/var/data/providers/gemini/accounts/colab/home');
    });
});
