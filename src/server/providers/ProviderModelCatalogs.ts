import type { CliCommand } from './cliCommands.ts';
import type { ProviderAccountId } from './providerAccounts.ts';

interface ProviderModelOption {
    id: string;
    label: string;
    efforts: string[];
    defaultEffort?: string | undefined;
}

interface ProviderModelCatalog {
    models: ProviderModelOption[];
    defaultModel: string | null;
    defaultEffort: string | null;
    currentModel?: string | null | undefined;
    currentEffort?: string | null | undefined;
    modelConfigId?: string | undefined;
    effortConfigId?: string | undefined;
    usesLegacySetModel?: boolean | undefined;
    // The slash commands the CLI listed in the same answer. They are kept apart from the models, see setCommands.
    commands?: CliCommand[] | undefined;
}

class ProviderModelCatalogs {
    private readonly catalogs = new Map<ProviderAccountId, ProviderModelCatalog>();
    private readonly commands = new Map<ProviderAccountId, CliCommand[]>();
    private readonly methods = new Map<ProviderAccountId, string | undefined>();
    private readonly revisions = new Map<ProviderAccountId, number>();

    get(provider: ProviderAccountId): ProviderModelCatalog | undefined {
        return this.catalogs.get(provider);
    }

    // The slash commands the CLI of the provider last reported, without the ones CloudBot leaves out.
    getCommands(provider: ProviderAccountId): CliCommand[] {
        return this.commands.get(provider) ?? [];
    }

    // False until the CLI of the provider has listed its commands with the sign-in it uses now.
    hasCommands(provider: ProviderAccountId): boolean {
        return this.commands.has(provider);
    }

    setCommands(provider: ProviderAccountId, commands: CliCommand[], revision: number): void {
        if (revision === this.revision(provider)) {
            this.commands.set(provider, commands);
        }
    }

    clear(provider: ProviderAccountId): void {
        this.catalogs.delete(provider);
        this.commands.delete(provider);
        this.revisions.set(provider, this.revision(provider) + 1);
    }

    revision(provider: ProviderAccountId): number {
        return this.revisions.get(provider) ?? 0;
    }

    getIfRevision(provider: ProviderAccountId, revision: number): ProviderModelCatalog | undefined {
        return revision === this.revision(provider) ? this.get(provider) : undefined;
    }

    useMethod(provider: ProviderAccountId, method: string | undefined): void {
        if (this.methods.has(provider) && this.methods.get(provider) !== method) {
            this.clear(provider);
        }

        this.methods.set(provider, method);
    }

    setIfRevision(provider: ProviderAccountId, catalog: ProviderModelCatalog, revision: number): ProviderModelCatalog | undefined {
        if (revision !== this.revision(provider)) {
            return undefined;
        }

        return this.set(provider, catalog);
    }

    set(provider: ProviderAccountId, catalog: ProviderModelCatalog): ProviderModelCatalog | undefined {
        if (catalog.models.length === 0) {
            return this.catalogs.get(provider);
        }

        const previous = this.catalogs.get(provider);
        const keepPreviousDefault = previous?.defaultModel !== null && previous?.defaultModel !== undefined
            && catalog.models.some(model => model.id === previous.defaultModel);
        const saved = previous === undefined
            ? catalog
            : {
                    ...catalog,
                    defaultModel: keepPreviousDefault ? previous.defaultModel : catalog.defaultModel,
                    defaultEffort: keepPreviousDefault ? previous.defaultEffort : catalog.defaultEffort,
                };

        this.catalogs.set(provider, saved);

        return saved;
    }
}

export { ProviderModelCatalogs };
export type { ProviderModelCatalog, ProviderModelOption };
