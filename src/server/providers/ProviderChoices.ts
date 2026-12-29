import type { SettingsStore } from '../store/SettingsStore.ts';
import { isProviderAccountId } from './providerAccounts.ts';
import type { ProviderAccountId } from './providerAccounts.ts';

const DEFAULT_KEY = 'provider.default';
const BOT_KEY_PREFIX = 'provider.bot.';

// Which provider account each bot runs on. A bot with no choice uses the default, which is the provider the owner connected first.
class ProviderChoices {
    private readonly settings: Pick<SettingsStore, 'get' | 'set'>;

    constructor(settings: Pick<SettingsStore, 'get' | 'set'>) {
        this.settings = settings;
    }

    async getDefault(): Promise<ProviderAccountId> {
        const stored = await this.settings.get(DEFAULT_KEY);

        return stored !== undefined && isProviderAccountId(stored) ? stored : 'claude';
    }

    async setDefault(provider: ProviderAccountId): Promise<void> {
        await this.settings.set(DEFAULT_KEY, provider);
    }

    async forBot(botId: string): Promise<ProviderAccountId> {
        const stored = await this.settings.get(BOT_KEY_PREFIX + botId);

        return stored !== undefined && isProviderAccountId(stored) ? stored : this.getDefault();
    }

    async setForBot(botId: string, provider: ProviderAccountId): Promise<void> {
        await this.settings.set(BOT_KEY_PREFIX + botId, provider);
    }
}

export { ProviderChoices };
