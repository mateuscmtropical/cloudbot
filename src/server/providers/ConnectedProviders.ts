import type { ProviderAccountId } from './providerAccounts.ts';

// A check of the sign-ins can take several seconds across CLIs. The answer is kept this long before refreshing in the background.
const CONNECTED_FRESH_MS = 60_000;

interface ConnectedCheck {
    connected: ProviderAccountId[];
    checkedAt: number;
    // The sign-ins changed since this check when this number is behind.
    version: number;
}

type ProviderStatusListener = (accountId: ProviderAccountId, isConnected: boolean) => void;
type ProgressiveAskProviders = (onChecked?: ProviderStatusListener) => Promise<ProviderAccountId[]>;

interface ProgressiveSubscription {
    // Accounts whose status is already known for the current version.
    known: ReadonlyMap<ProviderAccountId, boolean>;
    // True when a full check already completed for the current version.
    isComplete: boolean;
    // Resolves when the active check finishes (or immediately if already complete).
    done: Promise<ProviderAccountId[]>;
    // Unsubscribes from incremental updates.
    unsubscribe: () => void;
}

// Keeps the last answer about the connected providers, so a page or a turn does not wait for the CLIs each time.
// Also streams individual account statuses as each CLI check finishes.
class ConnectedProviders {
    private lastCheck: ConnectedCheck | undefined;
    private runningCheck: Promise<ConnectedCheck> | undefined;
    private runningVersion: number | undefined;
    private readonly knownInProgress = new Map<ProviderAccountId, boolean>();
    private readonly listeners = new Set<ProviderStatusListener>();

    constructor(
        private readonly askProviders: ProgressiveAskProviders,
        private readonly readVersion: () => number = () => 0,
    ) {}

    // The providers the last finished check saw, or undefined before the first one.
    last(): ProviderAccountId[] | undefined {
        return this.lastCheck?.version === this.readVersion() ? this.lastCheck.connected : undefined;
    }

    // Asks the providers now. A check already running is shared.
    check(): Promise<ProviderAccountId[]> {
        return this.startCheck()
            .then(check => check.version === this.readVersion() ? check.connected : this.check());
    }

    // The last answer is used at once, and an old one is checked again in the background. Only the first call, and the first
    // after a sign-in changed, waits for the CLIs. A check that was running during the change does not count.
    async read(): Promise<ProviderAccountId[]> {
        const version = this.readVersion();

        if (this.lastCheck === undefined || this.lastCheck.version !== version) {
            return this.check();
        }

        if (Date.now() - this.lastCheck.checkedAt > CONNECTED_FRESH_MS) {
            this.startCheck()
                .catch(() => undefined);
        }

        return this.lastCheck.connected;
    }

    // Subscribes to incremental provider status updates as each CLI finishes, returning any already-known snapshot at once.
    observe(onUpdate: ProviderStatusListener): ProgressiveSubscription {
        const version = this.readVersion();

        if (this.lastCheck !== undefined && this.lastCheck.version === version) {
            if (Date.now() - this.lastCheck.checkedAt > CONNECTED_FRESH_MS) {
                this.startCheck()
                    .catch(() => undefined);
            }

            const known = new Map<ProviderAccountId, boolean>();

            this.lastCheck.connected.forEach((accountId) => {
                known.set(accountId, true);
            });

            return {
                known,
                isComplete: true,
                done: Promise.resolve(this.lastCheck.connected),
                unsubscribe: () => undefined,
            };
        }

        const done = this.check();
        const known = this.runningVersion === version
            ? new Map<ProviderAccountId, boolean>(this.knownInProgress)
            : new Map<ProviderAccountId, boolean>();

        this.listeners.add(onUpdate);

        return {
            known,
            isComplete: false,
            done,
            unsubscribe: () => {
                this.listeners.delete(onUpdate);
            },
        };
    }

    private startCheck(): Promise<ConnectedCheck> {
        if (this.runningCheck !== undefined) {
            return this.runningCheck;
        }

        const version = this.readVersion();

        this.runningVersion = version;
        this.knownInProgress.clear();

        const emit = (accountId: ProviderAccountId, isConnected: boolean): void => {
            if (this.readVersion() !== version) {
                return;
            }

            this.knownInProgress.set(accountId, isConnected);
            this.listeners.forEach((listener) => {
                listener(accountId, isConnected);
            });
        };

        const check = this.askProviders(emit)
            .then((connected) => {
                this.lastCheck = { connected, checkedAt: Date.now(), version };

                return this.lastCheck;
            })
            .finally(() => {
                this.runningCheck = undefined;
                this.runningVersion = undefined;
                this.knownInProgress.clear();
            });

        this.runningCheck = check;

        return check;
    }
}

export { ConnectedProviders };
export type { ProgressiveAskProviders, ProgressiveSubscription, ProviderStatusListener };
