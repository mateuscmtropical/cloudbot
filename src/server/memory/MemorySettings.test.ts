import { describe, expect, it } from 'vitest';

import {
    DEFAULT_OBSERVATION_RETENTION_DAYS,
    MemorySettings,
    parseObservationRetentionDays,
    validateObservationRetentionDays,
} from './MemorySettings.ts';

function makeStore(): {
    get: (key: string) => Promise<string | undefined>;
    set: (key: string, value: string) => Promise<void>;
} {
    const map = new Map<string, string>();

    return {
        get: key => Promise.resolve(map.get(key)),
        set: (key, value) => {
            map.set(key, value);

            return Promise.resolve();
        },
    };
}

describe('MemorySettings', () => {
    it('defaults per-bot capture to enabled and persists toggles per bot', async () => {
        const settings = new MemorySettings(makeStore());

        expect(await settings.isCaptureEnabled('bot-a'))
            .toBe(true);

        await settings.setCaptureEnabled('bot-a', false);
        expect(await settings.isCaptureEnabled('bot-a'))
            .toBe(false);
        expect(await settings.isCaptureEnabled('bot-b'))
            .toBe(true);

        expect(await settings.listBotCaptureSettings([
            { id: 'bot-a', name: 'Ana' },
            { id: 'bot-b', name: 'Bruno' },
        ]))
            .toEqual([
                { botId: 'bot-a', botName: 'Ana', captureEnabled: false },
                { botId: 'bot-b', botName: 'Bruno', captureEnabled: true },
            ]);
    });

    it('defaults observation retention to 90 days and validates 0 or 7..3650', async () => {
        const settings = new MemorySettings(makeStore());

        expect(await settings.getObservationRetentionDays())
            .toBe(DEFAULT_OBSERVATION_RETENTION_DAYS);

        expect(await settings.setObservationRetentionDays(30))
            .toBe(30);
        expect(await settings.getObservationRetentionDays())
            .toBe(30);

        expect(await settings.setObservationRetentionDays(0))
            .toBe(0);
        expect(await settings.getObservationRetentionDays())
            .toBe(0);

        expect(() => validateObservationRetentionDays(-1))
            .toThrow(RangeError);
        expect(() => validateObservationRetentionDays(5))
            .toThrow(RangeError);
        expect(() => validateObservationRetentionDays(4000))
            .toThrow(RangeError);
        expect(() => validateObservationRetentionDays(14.5))
            .toThrow(RangeError);
        expect(parseObservationRetentionDays('bad'))
            .toBe(DEFAULT_OBSERVATION_RETENTION_DAYS);
    });
});
