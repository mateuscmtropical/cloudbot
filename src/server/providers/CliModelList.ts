import type { ProviderModelCatalog } from './ProviderModelCatalogs.ts';

// A CLI takes seconds to list its models, so an answer is kept for an hour. After a failure it is asked again a minute later.
const FRESH_MS = 60 * 60 * 1000;
const RETRY_MS = 60 * 1000;

interface ModelListAnswer {
    catalog: ProviderModelCatalog | undefined;
    readAt: number;
}

// The models a CLI lists now. A list that is too old or could not be read is undefined, so its names are never sent.
class CliModelList {
    private answer: ModelListAnswer | undefined;
    private running: Promise<ProviderModelCatalog | undefined> | undefined;

    constructor(private readonly readCatalog: () => Promise<ProviderModelCatalog | undefined>) {}

    // Never fails. A read already running is shared.
    read(): Promise<ProviderModelCatalog | undefined> {
        const answer = this.answer;
        const lifetime = answer?.catalog === undefined ? RETRY_MS : FRESH_MS;

        if (answer !== undefined && Date.now() - answer.readAt < lifetime) {
            return Promise.resolve(answer.catalog);
        }

        if (this.running !== undefined) {
            return this.running;
        }

        const running = this.readCatalog()
            .catch(() => undefined)
            .then((catalog) => {
                // A read that forget() overtook belongs to an old sign-in, so it is not kept.
                if (this.running === running) {
                    this.answer = { catalog, readAt: Date.now() };
                    this.running = undefined;
                }

                return catalog;
            });

        this.running = running;

        return running;
    }

    // Drops the list, since another account may have other models.
    forget(): void {
        this.answer = undefined;
        this.running = undefined;
    }
}

export { CliModelList };
