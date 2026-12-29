import type { AgentEvent } from '../agent/AgentEvent.ts';
import type { AgentRunner, TurnRequest } from '../agent/AgentRunner.ts';
import { baseProviderOf, fallbackProviderAccountLabel } from './providerAccounts.ts';
import type { ProviderAccountId } from './providerAccounts.ts';
import type { ProviderModelChoice } from '../store/ModelStore.ts';
import type { ProviderModelCatalogs } from './ProviderModelCatalogs.ts';

interface ProviderEngine {
    runner: AgentRunner;
    // False when the provider is not signed in. A turn then ends with a notice, it never moves to another provider.
    isConnected: () => Promise<boolean>;
    // Asks the CLI for its slash commands without a turn and keeps them in the model catalogs.
    loadCommands?: (() => Promise<void>) | undefined;
}

// An engine that holds a process or a server between turns closes it when CloudBot stops.
interface ClosableRunner extends AgentRunner {
    close?: () => Promise<void>;
}

interface ProviderRunnerOptions {
    engines: Partial<Record<ProviderAccountId, ProviderEngine>>;
    engineFor?: ((provider: ProviderAccountId) => ProviderEngine | undefined) | undefined;
    labelFor?: ((provider: ProviderAccountId) => string) | undefined;
    closeAll?: (() => Promise<void>) | undefined;
    providerFor: (botId: string) => Promise<ProviderAccountId>;
    providerChoiceFor?: (botId: string, provider: ProviderAccountId) => Promise<ProviderModelChoice | undefined>;
    modelCatalogs?: ProviderModelCatalogs | undefined;
    // Keeps the real name of the model a provider runs when no model was chosen, so the owner and the bot can see it.
    noteDefaultModel?: ((provider: ProviderAccountId, model: string) => Promise<void>) | undefined;
}

// A session id is tagged with its provider account, so a bot that moves to another provider or account starts a new
// session instead of resuming one the new engine or account does not know.
function tagSession(provider: ProviderAccountId, sessionId: string): string {
    return `${provider}:${sessionId}`;
}

function untagSession(provider: ProviderAccountId, sessionId: string | undefined): string | undefined {
    if (sessionId === undefined) {
        return undefined;
    }

    const prefix = `${provider}:`;

    if (sessionId.startsWith(prefix)) {
        return sessionId.slice(prefix.length);
    }

    // Sessions saved before providers existed are primary Claude sessions.
    return provider === 'claude' && !/^[a-z][a-z0-9-]*:/.test(sessionId) ? sessionId : undefined;
}

// The engine and the request a turn runs with, or the notice that stops it.
interface PreparedTurn {
    provider: ProviderAccountId;
    runner: AgentRunner;
    request: TurnRequest;
}

// Runs each turn on the engine of the provider account the bot uses.
class ProviderRunner implements AgentRunner {
    private readonly active = new Map<ProviderAccountId, number>();
    private readonly disconnecting = new Set<ProviderAccountId>();
    private readonly options: ProviderRunnerOptions;

    constructor(options: ProviderRunnerOptions) {
        this.options = options;
    }

    async* runTurn(request: TurnRequest): AsyncGenerator<AgentEvent> {
        const provider = request.provider ?? await this.options.providerFor(request.botId);

        this.active.set(provider, (this.active.get(provider) ?? 0) + 1);
        try {
            yield* this.runOn(provider, request);
        } finally {
            this.release(provider);
        }
    }

    async disconnect(provider: ProviderAccountId, logout: () => Promise<void>): Promise<boolean> {
        if (this.active.has(provider) || this.disconnecting.has(provider)) {
            return false;
        }

        this.disconnecting.add(provider);
        try {
            await logout();

            return true;
        } finally {
            this.disconnecting.delete(provider);
        }
    }

    private release(provider: ProviderAccountId): void {
        const count = this.active.get(provider) ?? 0;

        if (count <= 1) {
            this.active.delete(provider);
        } else {
            this.active.set(provider, count - 1);
        }
    }

    private async* runOn(provider: ProviderAccountId, request: TurnRequest): AsyncGenerator<AgentEvent> {
        const prepared = await this.prepareTurn(provider, request);

        if ('notice' in prepared) {
            yield { type: 'turn_error', message: prepared.notice, isUsageLimit: false };

            return;
        }

        const { runner, request: providerRequest } = prepared;
        let notedDefaultModel = false;

        for await (const event of runner.runTurn(providerRequest)) {
            if (!notedDefaultModel && event.type === 'session' && event.model !== undefined && (providerRequest.model ?? null) === null) {
                notedDefaultModel = true;
                await this.options.noteDefaultModel?.(provider, event.model);
            }

            yield event.type === 'session' ? { ...event, sessionId: tagSession(provider, event.sessionId) } : event;
        }
    }

    // Compacts the session on the engine of the request. The engine decides whether its provider can compact.
    async compactSession(request: TurnRequest): Promise<void> {
        const provider = request.provider ?? await this.options.providerFor(request.botId);

        this.active.set(provider, (this.active.get(provider) ?? 0) + 1);
        try {
            const prepared = await this.prepareTurn(provider, request);

            if ('notice' in prepared) {
                throw new Error(prepared.notice);
            }

            await prepared.runner.compactSession?.(prepared.request);
        } finally {
            this.release(provider);
        }
    }

    private async prepareTurn(provider: ProviderAccountId, request: TurnRequest): Promise<PreparedTurn | { notice: string }> {
        const engine = this.options.engineFor?.(provider) ?? this.options.engines[provider];
        const baseProvider = baseProviderOf(provider);
        const label = this.options.labelFor?.(provider) ?? fallbackProviderAccountLabel(provider);
        const owner = request.provider === undefined ? 'This bot' : 'This work';

        if (engine === undefined) {
            return { notice: `${owner} uses ${label}, which this server does not have. Ask me to switch this bot to another provider.` };
        }

        if (this.disconnecting.has(provider) || !await engine.isConnected()) {
            return { notice: `${owner} uses ${label}, which is not connected. Ask me to connect ${label} or to switch this bot to another provider.` };
        }

        const sessionId = untagSession(provider, request.sessionId);
        const providerRequest: TurnRequest = { ...request };

        delete providerRequest.provider;

        if (sessionId === undefined) {
            delete providerRequest.sessionId;
        } else {
            providerRequest.sessionId = sessionId;
        }

        if (provider !== 'claude') {
            const modelRevision = this.options.modelCatalogs?.revision(provider);
            const savedChoice = await this.options.providerChoiceFor?.(request.botId, provider);
            // Work with its own provider brings its own model and effort. The saved defaults still let the engine restore them.
            const choice = request.provider === undefined
                ? savedChoice
                : { model: request.model ?? null, effort: request.effort ?? null, defaultModel: savedChoice?.defaultModel ?? null, defaultEffort: savedChoice?.defaultEffort ?? null };
            const legacyGeminiModel = choice === undefined && baseProvider === 'gemini' && request.model?.startsWith('gemini-') === true ? request.model : undefined;

            delete providerRequest.model;
            delete providerRequest.effort;
            delete providerRequest.providerDefaultModel;
            delete providerRequest.providerDefaultEffort;

            if (choice !== undefined) {
                providerRequest.model = choice.model;
                providerRequest.effort = choice.effort;
                providerRequest.providerDefaultModel = choice.defaultModel;
                providerRequest.providerDefaultEffort = choice.defaultEffort;
            } else if (legacyGeminiModel !== undefined) {
                providerRequest.model = legacyGeminiModel;

                if (request.effort !== undefined) {
                    providerRequest.effort = request.effort;
                }
            }

            if (modelRevision !== undefined) {
                providerRequest.providerModelRevision = modelRevision;
            }
        }

        return { provider, runner: engine.runner, request: providerRequest };
    }

    async close(): Promise<void> {
        const runners = Object.values(this.options.engines)
            .filter((engine): engine is ProviderEngine => engine !== undefined)
            .map(engine => engine.runner as ClosableRunner);
        const closing = runners.map(runner => runner.close?.() ?? Promise.resolve());

        if (this.options.closeAll !== undefined) {
            const closeExtra = this.options.closeAll();

            closing.push(closeExtra);
        }

        await Promise.all(closing);
    }
}

export { ProviderRunner, tagSession, untagSession };
export type { ProviderEngine, ProviderRunnerOptions };
