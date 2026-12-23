import { describe, expect, it } from 'vitest';

import { ProviderModelCatalogs } from './ProviderModelCatalogs.ts';
import type { ProviderId } from './providerIds.ts';
import { readAgyCommands, readCliCommands, readCommandName } from './cliCommands.ts';

describe('readCliCommands', () => {
    it('keeps the names the CLI reported, with the short description first', () => {
        const commands = readCliCommands([
            { name: 'code-review', description: 'A long text', menuDescription: 'Review the\n  diff' },
            { name: 'plugin:skill' },
        ], 'claude');

        expect(commands)
            .toEqual([{ name: 'code-review', description: 'Review the diff' }, { name: 'plugin:skill', description: '' }]);
    });

    it.each(['login', 'Logout', 'clear', 'model', 'config', 'permissions', 'update-config', '__internal', 'two words', ''])('leaves out %j', (name) => {
        expect(readCliCommands([{ name, description: 'x' }], 'claude'))
            .toEqual([]);
    });

    it('leaves out what does not work in a turn of one CLI, and keeps the name on the others', () => {
        const listed = [{ name: 'compact' }, { name: 'deep-research' }, { name: 'loop' }, { name: 'plan' }, { name: 'goal' }];
        const namesOn = (provider: ProviderId): string[] => readCliCommands(listed, provider)
            .map(command => command.name);

        expect(namesOn('claude'))
            .toEqual(['compact', 'deep-research', 'loop', 'plan', 'goal']);
        expect(namesOn('grok'))
            .toEqual(['compact', 'plan', 'goal']);
        expect(namesOn('kimi'))
            .toEqual(['deep-research', 'plan', 'goal']);
        expect(namesOn('qwen'))
            .toEqual(['compact', 'deep-research', 'plan']);
    });

    it('gives no commands for an answer that is not a list', () => {
        expect(readCliCommands(undefined, 'claude'))
            .toEqual([]);
    });
});

describe('readAgyCommands', () => {
    it('keeps the commands that run in the headless mode of agy', () => {
        const output = JSON.stringify([{ name: 'plan', description: 'Plan first' }, { name: 'usage' }, { name: 'compact' }, { name: 'login' }]);

        expect(readAgyCommands(output))
            .toEqual([{ name: 'plan', description: 'Plan first' }]);
    });

    it('fails on an output that is not a list in JSON', () => {
        expect(() => readAgyCommands('not signed in'))
            .toThrow(SyntaxError);
    });
});

describe('readCommandName', () => {
    it.each([['/review src', 'review'], ['/review', 'review'], ['see /review', undefined], ['/ review', undefined]])('reads %j as %j', (text, name) => {
        expect(readCommandName(text))
            .toBe(name);
    });
});

describe('the commands of a provider', () => {
    it('belong to one provider and go when its sign-in changes', () => {
        const catalogs = new ProviderModelCatalogs();
        const revision = catalogs.revision('copilot');

        catalogs.setCommands('copilot', [{ name: 'plan', description: '' }], revision);

        expect(catalogs.getCommands('claude'))
            .toEqual([]);
        expect(catalogs.getCommands('copilot'))
            .toHaveLength(1);

        catalogs.clear('copilot');
        // A late answer of the old sign-in is not kept.
        catalogs.setCommands('copilot', [{ name: 'plan', description: '' }], revision);

        expect(catalogs.getCommands('copilot'))
            .toEqual([]);
    });
});
