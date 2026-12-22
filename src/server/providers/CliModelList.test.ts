import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CliModelList } from './CliModelList.ts';

const CATALOG = { models: [{ id: 'one', label: 'One', efforts: [] }], defaultModel: null, defaultEffort: null };

describe('CliModelList', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('shares a running read and keeps the answer for an hour', async () => {
        const readCatalog = vi.fn(() => Promise.resolve(CATALOG));
        const list = new CliModelList(readCatalog);
        const answers = await Promise.all([list.read(), list.read()]);

        expect(answers)
            .toEqual([CATALOG, CATALOG]);
        await list.read();
        expect(readCatalog)
            .toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(60 * 60 * 1000);
        await list.read();
        expect(readCatalog)
            .toHaveBeenCalledTimes(2);
    });

    it('gives no list after a failure, not the old one, and asks again a minute later', async () => {
        const readCatalog = vi.fn(() => Promise.resolve(CATALOG));
        const list = new CliModelList(readCatalog);

        await list.read();
        vi.advanceTimersByTime(60 * 60 * 1000);
        readCatalog.mockRejectedValueOnce(new Error('offline'));

        expect(await list.read())
            .toBeUndefined();
        expect(await list.read())
            .toBeUndefined();
        expect(readCatalog)
            .toHaveBeenCalledTimes(2);

        vi.advanceTimersByTime(60 * 1000);
        expect(await list.read())
            .toEqual(CATALOG);
    });

    it('does not keep a read that a sign-out overtook', async () => {
        const readCatalog = vi.fn(() => Promise.resolve(CATALOG));
        const list = new CliModelList(readCatalog);
        const overtaken = list.read();

        list.forget();
        await overtaken;
        await list.read();

        expect(readCatalog)
            .toHaveBeenCalledTimes(2);
    });
});
