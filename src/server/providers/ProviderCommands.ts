import type { ProviderModelCatalogs } from './ProviderModelCatalogs.ts';
import type { ProviderEngine } from './ProviderRunner.ts';
import type { ProviderId } from './providerIds.ts';

interface ProviderCommandsOptions {
    engines: Partial<Record<ProviderId, Pick<ProviderEngine, 'isConnected' | 'loadCommands'>>>;
    modelCatalogs: ProviderModelCatalogs;
    now?: () => number;
}

// A CLI that could not list its commands is asked again only after this time, so typing / does not start it each time.
const RETRY_MS = 60 * 1000;

// Asks a CLI for its slash commands before the first turn on it. A turn brings a newer list by itself.
class ProviderCommands {
    private readonly options: ProviderCommandsOptions;
    private readonly loads = new Map<ProviderId, { revision: number; startedAt: number; isRunning: boolean; done: Promise<void> }>();

    constructor(options: ProviderCommandsOptions) {
        this.options = options;
    }

    // Ends when the list is there, when the CLI has none, or after the wait. A slower list is there the next time. It never rejects.
    async load(provider: ProviderId, waitMs: number): Promise<void> {
        const { modelCatalogs } = this.options;

        if (modelCatalogs.hasCommands(provider) || this.options.engines[provider]?.loadCommands === undefined) {
            return;
        }

        const now = (this.options.now ?? Date.now)();
        const revision = modelCatalogs.revision(provider);
        const last = this.loads.get(provider);
        const isUsable = last?.revision === revision && (last.isRunning || now - last.startedAt < RETRY_MS);

        if (!isUsable) {
            const load = { revision, startedAt: now, isRunning: true, done: Promise.resolve() };

            load.done = this.ask(provider)
                .catch(() => {
                    console.error(`Could not read the slash commands of ${provider}.`);
                })
                .finally(() => {
                    load.isRunning = false;
                });
            this.loads.set(provider, load);
        }

        let timer: NodeJS.Timeout | undefined;
        const waited = new Promise<void>((resolve) => {
            timer = setTimeout(resolve, waitMs);
        });

        await Promise.race([this.loads.get(provider)?.done, waited]);
        clearTimeout(timer);
    }

    private async ask(provider: ProviderId): Promise<void> {
        const engine = this.options.engines[provider];

        // A sign-in check of an ACP agent opens a session too, so it can bring the list already.
        if (await engine?.isConnected() === true && !this.options.modelCatalogs.hasCommands(provider)) {
            await engine?.loadCommands?.();
        }
    }
}

export { ProviderCommands };
export type { ProviderCommandsOptions };
