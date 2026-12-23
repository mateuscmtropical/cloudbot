import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProviderCommands } from './ProviderCommands.ts';
import { ProviderModelCatalogs } from './ProviderModelCatalogs.ts';

describe('ProviderCommands', () => {
    let catalogs: ProviderModelCatalogs;
    let now: number;

    beforeEach(() => {
        catalogs = new ProviderModelCatalogs();
        now = 0;
        vi.spyOn(console, 'error')
            .mockImplementation(() => undefined);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    function makeCommands(loadCommands: () => Promise<void>, isConnected = true): ProviderCommands {
        return new ProviderCommands({
            engines: { grok: { isConnected: () => Promise.resolve(isConnected), loadCommands } },
            modelCatalogs: catalogs,
            now: () => now,
        });
    }

    it('asks the CLI once for two readers and not again when the list is there', async () => {
        const loadCommands = vi.fn((): Promise<void> => {
            catalogs.setCommands('grok', [{ name: 'compact', description: '' }], catalogs.revision('grok'));

            return Promise.resolve();
        });
        const commands = makeCommands(loadCommands);

        await Promise.all([commands.load('grok', 1000), commands.load('grok', 1000)]);
        await commands.load('grok', 1000);

        expect(loadCommands)
            .toHaveBeenCalledTimes(1);
    });

    it('does not start a CLI that is not signed in', async () => {
        const loadCommands = vi.fn(() => Promise.resolve());

        await makeCommands(loadCommands, false)
            .load('grok', 1000);

        expect(loadCommands)
            .not.toHaveBeenCalled();
    });

    it('ends without an error for a provider that has no way to list commands', async () => {
        const commands = makeCommands(() => Promise.resolve());

        await expect(commands.load('kimi', 1000)).resolves.toBeUndefined();
    });

    it('does not wait longer than asked for a slow CLI', async () => {
        const commands = makeCommands(() => new Promise<void>(() => undefined));

        await expect(commands.load('grok', 10)).resolves.toBeUndefined();
    });

    it('asks a CLI that failed again only after a minute, or at once with another sign-in', async () => {
        const loadCommands = vi.fn(() => Promise.reject(new Error('no session')));
        const commands = makeCommands(loadCommands);

        await commands.load('grok', 1000);
        now = 59_000;
        await commands.load('grok', 1000);

        expect(loadCommands)
            .toHaveBeenCalledTimes(1);

        now = 60_000;
        await commands.load('grok', 1000);

        expect(loadCommands)
            .toHaveBeenCalledTimes(2);

        catalogs.clear('grok');
        await commands.load('grok', 1000);

        expect(loadCommands)
            .toHaveBeenCalledTimes(3);
    });
});
