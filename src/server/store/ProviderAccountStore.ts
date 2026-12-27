import { asc, eq } from 'drizzle-orm';

import type { ProviderId } from '../providers/providerIds.ts';
import { providerAccounts } from './schema.ts';
import type { AppDatabase, StoreOptions } from './types.ts';

type ProviderAccountRecord = typeof providerAccounts.$inferSelect;

interface ProviderAccountInput {
    id: string;
    provider: ProviderId;
    label: string;
    method?: string | null | undefined;
}

// Persisted metadata for named AI provider accounts (both renamed primary accounts and extra accounts).
class ProviderAccountStore {
    private readonly database: AppDatabase;
    private readonly now: () => number;

    constructor(database: AppDatabase, options: StoreOptions = {}) {
        this.database = database;
        this.now = options.now ?? (() => Date.now());
    }

    async list(): Promise<ProviderAccountRecord[]> {
        const createdOrder = asc(providerAccounts.createdAt);

        return this.database.select()
            .from(providerAccounts)
            .orderBy(createdOrder);
    }

    async listByProvider(provider: ProviderId): Promise<ProviderAccountRecord[]> {
        const providerCondition = eq(providerAccounts.provider, provider);
        const createdOrder = asc(providerAccounts.createdAt);

        return this.database.select()
            .from(providerAccounts)
            .where(providerCondition)
            .orderBy(createdOrder);
    }

    async getById(id: string): Promise<ProviderAccountRecord | undefined> {
        const idCondition = eq(providerAccounts.id, id);
        const rows = await this.database.select()
            .from(providerAccounts)
            .where(idCondition);

        return rows[0];
    }

    async save(input: ProviderAccountInput): Promise<ProviderAccountRecord> {
        const existing = await this.getById(input.id);
        const method = input.method === undefined ? existing?.method ?? null : input.method;

        if (existing === undefined) {
            await this.database.insert(providerAccounts)
                .values({
                    id: input.id,
                    provider: input.provider,
                    label: input.label,
                    method,
                    createdAt: this.now(),
                });
        } else {
            const idCondition = eq(providerAccounts.id, input.id);

            await this.database.update(providerAccounts)
                .set({ label: input.label, method })
                .where(idCondition);
        }

        const saved = await this.getById(input.id);

        if (saved === undefined) {
            throw new Error('The provider account could not be read back.');
        }

        return saved;
    }

    async rename(id: string, label: string): Promise<ProviderAccountRecord | undefined> {
        const existing = await this.getById(id);

        if (existing === undefined) {
            return undefined;
        }

        const idCondition = eq(providerAccounts.id, id);

        await this.database.update(providerAccounts)
            .set({ label })
            .where(idCondition);

        return this.getById(id);
    }

    async setMethod(id: string, method: string | null): Promise<void> {
        const idCondition = eq(providerAccounts.id, id);

        await this.database.update(providerAccounts)
            .set({ method })
            .where(idCondition);
    }

    async remove(id: string): Promise<boolean> {
        const existing = await this.getById(id);

        if (existing === undefined) {
            return false;
        }

        const idCondition = eq(providerAccounts.id, id);

        await this.database.delete(providerAccounts)
            .where(idCondition);

        return true;
    }
}

export { ProviderAccountStore };
export type { ProviderAccountInput, ProviderAccountRecord };
