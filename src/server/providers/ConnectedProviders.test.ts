import { describe, expect, it, vi } from 'vitest';

import { ConnectedProviders } from './ConnectedProviders.ts';
import type { ProviderId } from './providerIds.ts';

describe('ConnectedProviders', () => {
    it('discards a cached or pending result from before disconnect', async () => {
        let version = 0;
        const old = Promise.withResolvers<ProviderId[]>();
        const ask = vi.fn<() => Promise<ProviderId[]>>()
            .mockResolvedValueOnce(['gemini'])
            .mockReturnValueOnce(old.promise)
            .mockResolvedValue([]);
        const providers = new ConnectedProviders(ask, () => version);

        await providers.read();
        const pending = providers.check();

        version += 1;
        expect(providers.last())
            .toBeUndefined();
        old.resolve(['gemini']);
        expect(await pending)
            .toEqual([]);
    });

    it('asks the CLIs once for reads close together and again after a sign-in changed', async () => {
        let version = 1;
        const askProviders = vi.fn((): Promise<ProviderId[]> => Promise.resolve(['claude']));
        const connected = new ConnectedProviders(askProviders, () => version);

        await connected.read();
        await connected.read();

        expect(askProviders)
            .toHaveBeenCalledTimes(1);

        version = 2;
        askProviders.mockResolvedValue(['claude', 'gemini']);

        await expect(connected.read())
            .resolves
            .toEqual(['claude', 'gemini']);
        expect(askProviders)
            .toHaveBeenCalledTimes(2);
    });

    it('shares one running check and keeps its answer as the last one', async () => {
        const askProviders = vi.fn((): Promise<ProviderId[]> => Promise.resolve(['gemini']));
        const connected = new ConnectedProviders(askProviders);

        expect(connected.last())
            .toBeUndefined();

        await Promise.all([connected.check(), connected.read()]);

        expect(askProviders)
            .toHaveBeenCalledTimes(1);
        expect(connected.last())
            .toEqual(['gemini']);
    });

    it('streams incremental account statuses through observe as each check resolves', async () => {
        const finishGemini = Promise.withResolvers<undefined>();
        const updates: Array<[string, boolean]> = [];
        const connected = new ConnectedProviders(async (onChecked) => {
            onChecked?.('claude', true);
            await finishGemini.promise;
            onChecked?.('gemini', false);

            return ['claude'];
        });

        const subscription = connected.observe((id, isConnected) => {
            updates.push([id, isConnected]);
        });

        expect(subscription.isComplete)
            .toBe(false);
        expect(subscription.known.get('claude'))
            .toBe(true);

        finishGemini.resolve(undefined);
        expect(await subscription.done)
            .toEqual(['claude']);
        expect(updates)
            .toEqual([['gemini', false]]);
        subscription.unsubscribe();

        // A second observer after completion gets the full snapshot immediately.
        const second = connected.observe(() => undefined);

        expect(second.isComplete)
            .toBe(true);
        expect(second.known.get('claude'))
            .toBe(true);
    });
});
