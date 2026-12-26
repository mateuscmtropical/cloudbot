import type { BotMemoryCaptureSetting } from '../../shared/memorySettingsTypes.ts';

// Stores per-bot capture toggles (default on) and instance-level raw observation retention days (default 90)
// in CloudBot's SQLite settings table without needing a schema migration.

const DEFAULT_OBSERVATION_RETENTION_DAYS = 90;
const MIN_OBSERVATION_RETENTION_DAYS = 7;
const MAX_OBSERVATION_RETENTION_DAYS = 3_650;
const RETENTION_SETTING_KEY = 'memory.retention.observationDays';
const CAPTURE_SETTING_PREFIX = 'memory.capture.enabled.';

interface MemoryKeyValueStore {
    get: (key: string) => Promise<string | undefined>;
    set: (key: string, value: string) => Promise<void>;
}

interface NamedBot {
    id: string;
    name: string;
}

function captureKeyForBot(botId: string): string {
    return `${CAPTURE_SETTING_PREFIX}${botId}`;
}

function parseObservationRetentionDays(raw: string | undefined): number {
    if (raw === undefined || raw.trim() === '') {
        return DEFAULT_OBSERVATION_RETENTION_DAYS;
    }

    const trimmed = raw.trim();
    const parsed = Number(trimmed);

    if (!Number.isInteger(parsed)) {
        return DEFAULT_OBSERVATION_RETENTION_DAYS;
    }

    if (parsed === 0) {
        return 0;
    }

    if (parsed < MIN_OBSERVATION_RETENTION_DAYS || parsed > MAX_OBSERVATION_RETENTION_DAYS) {
        return DEFAULT_OBSERVATION_RETENTION_DAYS;
    }

    return parsed;
}

function validateObservationRetentionDays(days: number): number {
    if (!Number.isInteger(days)) {
        throw new RangeError('Observation retention days must be a whole number.');
    }

    if (days !== 0 && (days < MIN_OBSERVATION_RETENTION_DAYS || days > MAX_OBSERVATION_RETENTION_DAYS)) {
        throw new RangeError(`Observation retention days must be 0 (off) or between ${String(MIN_OBSERVATION_RETENTION_DAYS)} and ${String(MAX_OBSERVATION_RETENTION_DAYS)}.`);
    }

    return days;
}

class MemorySettings {
    private readonly store: MemoryKeyValueStore;

    constructor(store: MemoryKeyValueStore) {
        this.store = store;
    }

    // Capture is on by default for every bot unless explicitly turned off for that bot.
    async isCaptureEnabled(botId: string): Promise<boolean> {
        const key = captureKeyForBot(botId);
        const stored = await this.store.get(key);

        return stored !== 'off';
    }

    async setCaptureEnabled(botId: string, enabled: boolean): Promise<void> {
        const key = captureKeyForBot(botId);

        await this.store.set(key, enabled ? 'on' : 'off');
    }

    async getObservationRetentionDays(): Promise<number> {
        const stored = await this.store.get(RETENTION_SETTING_KEY);

        return parseObservationRetentionDays(stored);
    }

    async setObservationRetentionDays(days: number): Promise<number> {
        const validDays = validateObservationRetentionDays(days);
        const serializedDays = String(validDays);

        await this.store.set(RETENTION_SETTING_KEY, serializedDays);

        return validDays;
    }

    async listBotCaptureSettings(bots: readonly NamedBot[]): Promise<BotMemoryCaptureSetting[]> {
        const promises = bots.map(async (bot): Promise<BotMemoryCaptureSetting> => {
            const captureEnabled = await this.isCaptureEnabled(bot.id);

            return {
                botId: bot.id,
                botName: bot.name,
                captureEnabled,
            };
        });

        return Promise.all(promises);
    }
}

export {
    CAPTURE_SETTING_PREFIX,
    DEFAULT_OBSERVATION_RETENTION_DAYS,
    MAX_OBSERVATION_RETENTION_DAYS,
    MIN_OBSERVATION_RETENTION_DAYS,
    MemorySettings,
    RETENTION_SETTING_KEY,
    parseObservationRetentionDays,
    validateObservationRetentionDays,
};
export type { MemoryKeyValueStore, NamedBot };
