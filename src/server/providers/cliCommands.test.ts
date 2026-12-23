import { describe, expect, it } from 'vitest';

import { ProviderModelCatalogs } from './ProviderModelCatalogs.ts';
import { readCliCommands, readCommandName } from './cliCommands.ts';

describe('readCliCommands', () => {
    it('keeps the names the CLI reported, with the short description first', () => {
        const commands = readCliCommands([
            { name: 'code-review', description: 'A long text', menuDescription: 'Review the\n  diff' },
            { name: 'plugin:skill' },
        ]);

        expect(commands)
            .toEqual([{ name: 'code-review', description: 'Review the diff' }, { name: 'plugin:skill', description: '' }]);
    });

    it.each(['login', 'Logout', 'clear', 'model', 'config', 'permissions', 'update-config', '__internal', 'two words', ''])('leaves out %j', (name) => {
        expect(readCliCommands([{ name, description: 'x' }]))
            .toEqual([]);
    });

    it('gives no commands for an answer that is not a list', () => {
        expect(readCliCommands(undefined))
            .toEqual([]);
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
