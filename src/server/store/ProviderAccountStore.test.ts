import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDatabase } from './openDatabase.ts';
import type { OpenedDatabase } from './openDatabase.ts';
import { ProviderAccountStore } from './ProviderAccountStore.ts';

describe('ProviderAccountStore', () => {
    let handle: OpenedDatabase;
    let store: ProviderAccountStore;
    let clock = 1000;

    beforeEach(async () => {
        clock = 1000;
        handle = await openDatabase(':memory:');
        store = new ProviderAccountStore(handle.db, {
            now: () => {
                clock += 10;

                return clock;
            },
        });
    });

    afterEach(() => {
        handle.close();
    });

    it('saves, lists, renames, updates method and removes accounts', async () => {
        const first = await store.save({ id: 'claude--work', provider: 'claude', label: 'Work', method: 'subscription' });
        const second = await store.save({ id: 'gemini--colab', provider: 'gemini', label: 'Colab Pro', method: 'subscription' });

        expect(first.label)
            .toBe('Work');
        expect(first.method)
            .toBe('subscription');
        expect((await store.list()).map(row => row.id))
            .toEqual(['claude--work', 'gemini--colab']);
        expect((await store.listByProvider('claude')).map(row => row.id))
            .toEqual(['claude--work']);

        const renamed = await store.rename('claude--work', 'Team');

        expect(renamed?.label)
            .toBe('Team');
        expect(await store.rename('claude--missing', 'Ghost'))
            .toBeUndefined();

        await store.setMethod('claude--work', 'apiKey');
        expect((await store.getById('claude--work'))?.method)
            .toBe('apiKey');

        const updated = await store.save({ id: second.id, provider: 'gemini', label: 'Colab Ultra' });

        expect(updated.label)
            .toBe('Colab Ultra');
        expect(updated.method)
            .toBe('subscription');

        expect(await store.remove('claude--work'))
            .toBe(true);
        expect(await store.remove('claude--work'))
            .toBe(false);
        expect((await store.list()).map(row => row.id))
            .toEqual(['gemini--colab']);
    });
});
