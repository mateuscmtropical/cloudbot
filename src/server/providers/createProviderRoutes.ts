import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';

import { isPermissionMode } from '../../shared/permissionModes.ts';
import type { PermissionMode } from '../../shared/permissionModes.ts';
import type {
    BotProviderSummary,
    LiveRuntimeSummary,
    ProviderChoiceSummary,
    ProviderConnectResponse,
    ProviderStreamSnapshotEvent,
    ProviderStreamUpdateEvent,
    ProviderUsageStreamPlanEvent,
    SlashCommandSummary,
} from '../../shared/providerTypes.ts';
import { shortModelName } from '../../shared/shortModelName.ts';
import { EFFORT_LEVELS, isClaudeModel, isEffortLevel, isValidModel } from '../models/modelChoices.ts';
import { ProviderDisconnectError } from '../setup/SetupConversation.ts';
import type { ModelStore } from '../store/ModelStore.ts';
import { ConnectedProviders } from './ConnectedProviders.ts';
import type { ProviderModelCatalogs } from './ProviderModelCatalogs.ts';
import { claudeModelOptions } from './WorkSettings.ts';
import type { WorkSettings } from './WorkSettings.ts';
import type { ProviderToolDependencies } from './createProviderTools.ts';
import { baseProviderOf, fallbackProviderAccountLabel, isProviderAccountId, normalizeProviderAccountLabel } from './providerAccounts.ts';
import type { ProviderAccountId } from './providerAccounts.ts';
import { PROVIDER_LABELS, isProviderId } from './providerIds.ts';

interface ProviderErrorResponse {
    error: string;
}

interface LiveTurnRuntimeInfo {
    provider: ProviderAccountId;
    model: string | null;
    requestedModel: string | null;
    effort: string | null;
    canSwitchModel: boolean;
    canSwitchEffort: boolean;
}

// The provider routes are owner settings behind the session check. The bot changes its own provider with provider_use.
interface ProviderRoutesOptions {
    providers: ProviderToolDependencies;
    modelStore: Pick<ModelStore, 'get' | 'set' | 'getEfforts' | 'setEfforts' | 'getProviderChoice' | 'setProviderChoice'>;
    modelCatalogs?: ProviderModelCatalogs | undefined;
    hasBot: (botId: string) => Promise<boolean>;
    // What typing / in the chat of the bot offers.
    listSlashCommands?: (botId: string) => Promise<SlashCommandSummary[]>;
    // Only the owner changes the mode, here behind the session check. No bot tool reaches it, so a page cannot talk a bot into YOLO.
    permissionModes: {
        get: (botId: string) => Promise<PermissionMode>;
        set: (botId: string, mode: PermissionMode) => Promise<void>;
    };
    // The bot whose chat holds the sign-in of a provider.
    setupBotId: string;
    // Knows the real name of a default model once the provider reported it.
    workSettings?: Pick<WorkSettings, 'defaultModelName'>;
    // Reads the real model and effort answering on a live process for this chat, when one is running.
    getLiveRuntime?: ((botId: string) => LiveTurnRuntimeInfo | undefined) | undefined;
    // Applies a saved chat model or effort change to a live process without stopping it or its subagents.
    onModelChoiceChanged?: ((botId: string) => Promise<void>) | undefined;
}

const LIVE_SWITCH_NEXT_MESSAGE_NOTE = 'Your next chat message switches this session to your choice.';
const LIVE_SWITCH_AFTER_SESSION_NOTE = 'Takes effect when the current session and its background work finish.';

function buildLiveRuntimeSummary(
    live: LiveTurnRuntimeInfo | undefined,
    provider: ProviderAccountId,
    selectedModel: string | null,
    selectedEffort: string | null,
): LiveRuntimeSummary | undefined {
    if (live === undefined || live.provider !== provider) {
        return undefined;
    }

    const modelDiffers = live.requestedModel !== selectedModel && (live.model === null || live.model !== selectedModel);
    const effortDiffers = live.effort !== selectedEffort;

    if (!modelDiffers && !effortDiffers) {
        return undefined;
    }

    const canApplyModel = !modelDiffers || live.canSwitchModel;
    const canApplyEffort = !effortDiffers || (live.canSwitchEffort && selectedEffort !== null);

    return {
        model: live.model ?? live.requestedModel,
        effort: live.effort,
        note: canApplyModel && canApplyEffort ? LIVE_SWITCH_NEXT_MESSAGE_NOTE : LIVE_SWITCH_AFTER_SESSION_NOTE,
    };
}

const BOT_NOT_FOUND: ProviderErrorResponse = { error: 'No bot has this id.' };
const USAGE_NOT_READ: ProviderErrorResponse = { error: 'The plan usage could not be read.' };
const INVALID_BODY: ProviderErrorResponse = { error: 'Send a JSON body with a provider.' };
const UNKNOWN_PROVIDER: ProviderErrorResponse = { error: 'This server does not run that provider.' };
const NOT_CONNECTED: ProviderErrorResponse = { error: 'That provider is not connected. Connect it first.' };
const NO_MODEL_OPTIONS: ProviderErrorResponse = { error: 'This provider does not advertise selectable models.' };
const INVALID_MODEL_CHOICE: ProviderErrorResponse = { error: 'Choose a model from the current provider list.' };
const INVALID_EFFORT_CHOICE: ProviderErrorResponse = { error: 'Choose an effort offered for the selected model.' };
const INVALID_PERMISSION_MODE: ProviderErrorResponse = { error: 'Send a JSON body with a mode: ask, auto or yolo.' };
const DISCONNECT_FAILURES = {
    setupUnavailable: { status: 409, message: 'Setup is unavailable. Try again in a moment.' },
    signInInProgress: { status: 409, message: 'Finish this provider\'s sign-in before disconnecting it.' },
    connectionUnknown: { status: 502, message: 'Could not confirm a connection to remove. Refresh the provider list and try again.' },
    logoutUnavailable: { status: 502, message: 'This provider cannot sign out safely in the current installation.' },
    logoutFailed: { status: 502, message: 'The provider CLI could not confirm logout. Check the server log and try again.' },
    unexpected: { status: 502, message: 'Could not disconnect the provider. Check the server log and try again.' },
} as const;

function labelOf(options: ProviderRoutesOptions, provider: ProviderAccountId): string {
    return options.providers.labelFor?.(provider) ?? fallbackProviderAccountLabel(provider);
}

function accountMetaOf(options: ProviderRoutesOptions, provider: ProviderAccountId): { baseProvider?: string; accountLabel?: string } {
    const baseProvider = baseProviderOf(provider);
    const accountLabel = options.providers.accountLabelFor?.(provider);

    return {
        ...(baseProvider === undefined || baseProvider === provider ? {} : { baseProvider }),
        ...(accountLabel === undefined ? {} : { accountLabel }),
    };
}

// Only the models a provider takes are shown. The claude models belong to Claude, and gemini- models to Gemini.
function modelFor(provider: ProviderAccountId, chatModel: string | null): string | null {
    if (chatModel === null) {
        return null;
    }

    const baseProvider = baseProviderOf(provider);

    if (baseProvider === 'claude') {
        return isClaudeModel(chatModel) ? chatModel : null;
    }

    return baseProvider === 'gemini' && chatModel.startsWith('gemini-') ? chatModel : null;
}

// The choices of primary Claude live in the bot's chat model and effort. Extra Claude accounts keep theirs in bot_provider_models.
async function summarizeClaude(options: ProviderRoutesOptions, botId: string, provider: ProviderAccountId): Promise<BotProviderSummary> {
    const isPrimary = provider === 'claude';
    const model = isPrimary
        ? modelFor('claude', (await options.modelStore.get(botId)).chat)
        : (await options.modelStore.getProviderChoice(botId, provider))?.model ?? null;
    const effort = isPrimary
        ? (await options.modelStore.getEfforts(botId)).chat
        : (await options.modelStore.getProviderChoice(botId, provider))?.effort ?? null;
    const defaultName = await options.workSettings?.defaultModelName(provider);
    const permissionMode = await options.permissionModes.get(botId);
    const modelOptions = claudeModelOptions(model, options.modelCatalogs?.get(provider));
    const liveRuntime = buildLiveRuntimeSummary(options.getLiveRuntime?.(botId), provider, model, effort);

    return {
        provider,
        ...accountMetaOf(options, provider),
        label: labelOf(options, provider),
        model: model ?? defaultName ?? null,
        modelOptions,
        selectedModel: model,
        selectedEffort: effort,
        effortOptions: modelOptions.find(option => option.id === model)?.efforts ?? [...EFFORT_LEVELS],
        permissionMode,
        ...(liveRuntime === undefined ? {} : { liveRuntime }),
    };
}

interface StreamAbortHandle {
    promise: Promise<void>;
    isAborted: () => boolean;
    dispose: () => void;
}

function createStreamAbort(stream: { aborted: boolean; onAbort: (listener: () => void) => void }, requestSignal: AbortSignal): StreamAbortHandle {
    const state = {
        aborted: requestSignal.aborted || stream.aborted,
        resolve: (): void => undefined,
    };
    const promise = new Promise<void>((resolve) => {
        state.resolve = resolve;
    });
    const markAborted = (): void => {
        state.aborted = true;
        state.resolve();
    };

    if (state.aborted) {
        state.resolve();
    } else {
        stream.onAbort(markAborted);
        requestSignal.addEventListener('abort', markAborted, { once: true });
    }

    return {
        promise,
        isAborted: () => state.aborted || requestSignal.aborted || stream.aborted,
        dispose: () => {
            requestSignal.removeEventListener('abort', markAborted);
        },
    };
}

async function saveClaudeChoice(
    options: ProviderRoutesOptions,
    botId: string,
    provider: ProviderAccountId,
    fields: Record<string, unknown>,
): Promise<ProviderErrorResponse | undefined> {
    const { model, effort } = fields;

    if (model !== undefined && model !== null && (typeof model !== 'string' || !isValidModel(model) || !isClaudeModel(model))) {
        return INVALID_MODEL_CHOICE;
    }

    if (effort !== undefined && effort !== null && !isEffortLevel(effort)) {
        return INVALID_EFFORT_CHOICE;
    }

    if (provider !== 'claude') {
        const stored = await options.modelStore.getProviderChoice(botId, provider);
        const nextModel = model === undefined ? stored?.model ?? null : model;
        const nextEffort = effort === undefined ? stored?.effort ?? null : effort;

        await options.modelStore.setProviderChoice(botId, provider, {
            model: nextModel,
            effort: nextEffort,
            defaultModel: stored?.defaultModel ?? null,
            defaultEffort: stored?.defaultEffort ?? null,
        });

        return undefined;
    }

    if (model !== undefined) {
        const choices = await options.modelStore.get(botId);

        await options.modelStore.set(botId, { ...choices, chat: model });
    }

    if (effort !== undefined) {
        const efforts = await options.modelStore.getEfforts(botId);

        await options.modelStore.setEfforts(botId, { ...efforts, chat: effort });
    }

    return undefined;
}

async function summarize(options: ProviderRoutesOptions, botId: string): Promise<BotProviderSummary> {
    const provider = await options.providers.providerFor(botId);
    const baseProvider = baseProviderOf(provider);

    if (options.providers.isDisconnected?.(provider) === true) {
        const permissionMode = await options.permissionModes.get(botId);

        return { provider, ...accountMetaOf(options, provider), label: labelOf(options, provider), model: null, modelOptions: [], selectedModel: null, selectedEffort: null, effortOptions: [], permissionMode };
    }

    if (baseProvider === 'claude') {
        return summarizeClaude(options, botId, provider);
    }

    const choices = await options.modelStore.get(botId);
    const providerChoice = await options.modelStore.getProviderChoice(botId, provider);
    const catalog = options.modelCatalogs?.get(provider);
    const legacyGemini = provider === 'gemini' && choices.chat?.startsWith('gemini-') === true ? choices.chat : null;
    const selectedModel = providerChoice?.model ?? null;
    const savedDefaultIsOffered = catalog !== undefined && providerChoice?.defaultModel !== null && providerChoice?.defaultModel !== undefined
        && catalog.models.some(option => option.id === providerChoice.defaultModel);
    const providerDefaultModel = savedDefaultIsOffered ? providerChoice.defaultModel : catalog?.defaultModel ?? providerChoice?.defaultModel ?? null;
    const hasSelectableModels = (catalog?.models.length ?? 0) > 0;
    const model = providerChoice !== undefined && !hasSelectableModels
        ? null
        : providerChoice === undefined ? legacyGemini ?? providerDefaultModel : selectedModel ?? providerDefaultModel;
    const selectedOption = catalog?.models.find(option => option.id === (selectedModel ?? providerDefaultModel));
    const permissionMode = await options.permissionModes.get(botId);
    const selectedEffort = providerChoice?.effort ?? null;
    const liveRuntime = buildLiveRuntimeSummary(options.getLiveRuntime?.(botId), provider, selectedModel, selectedEffort);

    return {
        provider,
        ...accountMetaOf(options, provider),
        label: labelOf(options, provider),
        model,
        modelOptions: catalog?.models ?? [],
        selectedModel,
        selectedEffort,
        effortOptions: selectedOption?.efforts ?? [],
        permissionMode,
        ...(liveRuntime === undefined ? {} : { liveRuntime }),
    };
}

function createProviderRoutes(options: ProviderRoutesOptions): Hono {
    const routes = new Hono();
    const askProviders = (): Promise<ProviderAccountId[]> => options.providers.checkConnected?.() ?? options.providers.connected();
    const connectedProviders = options.providers.connectedProviders ?? new ConnectedProviders(askProviders, () => options.providers.connectionVersion?.() ?? 0);

    const listAccountChoices = async (): Promise<Array<{ id: ProviderAccountId; baseProvider: string; label: string; accountLabel: string | undefined; isAdditionalAccount: boolean }>> => {
        if (options.providers.listAccounts === undefined) {
            return options.providers.available.map(id => ({ id, baseProvider: id, label: PROVIDER_LABELS[id], accountLabel: undefined, isAdditionalAccount: false }));
        }

        const listed = await options.providers.listAccounts();

        return listed.map(account => ({ ...account, accountLabel: account.accountLabel }));
    };

    const toProviderSummary = (
        account: { id: ProviderAccountId; baseProvider: string; label: string; accountLabel: string | undefined; isAdditionalAccount: boolean },
        isConnected: boolean,
    ): ProviderChoiceSummary => ({
        id: account.id,
        ...(account.baseProvider === account.id ? {} : { baseProvider: account.baseProvider }),
        ...(account.accountLabel === undefined ? {} : { accountLabel: account.accountLabel }),
        ...(account.isAdditionalAccount ? { isAdditionalAccount: true } : {}),
        label: account.label,
        isConnected,
    });

    // Whether a provider is connected is checked with its CLI, which takes time. So the list is its own route, read when the menu opens.
    routes.get('/api/providers', async (context) => {
        const connected = await connectedProviders.read();
        const accounts = await listAccountChoices();
        const providers: ProviderChoiceSummary[] = accounts.map((account) => {
            const isConnected = connected.includes(account.id);

            return toProviderSummary(account, isConnected);
        });

        return context.json(providers);
    });

    // Streams provider statuses as each CLI check finishes so the menu can render immediately instead of blocking on the slowest CLI.
    routes.get('/api/providers/stream', (context) => {
        const requestSignal = context.req.raw.signal;

        return streamSSE(context, async (stream) => {
            const abort = createStreamAbort(stream, requestSignal);

            if (abort.isAborted()) {
                abort.dispose();

                return;
            }

            let subscription: ReturnType<ConnectedProviders['observe']> | undefined;

            try {
                const accounts = await listAccountChoices();

                if (abort.isAborted()) {
                    return;
                }

                const accountIds = accounts.map(account => account.id);
                const knownIds = new Set(accountIds);
                const emitted = new Map<string, boolean>();
                let writeChain = Promise.resolve();
                const enqueue = (eventName: string, data: unknown): void => {
                    if (abort.isAborted()) {
                        return;
                    }

                    const serialized = JSON.stringify(data);

                    writeChain = writeChain.then(() => stream.writeSSE({ event: eventName, data: serialized }))
                        .catch(() => undefined);
                };

                subscription = connectedProviders.observe((accountId, isConnected) => {
                    if (!knownIds.has(accountId)) {
                        return;
                    }

                    emitted.set(accountId, isConnected);
                    const update: ProviderStreamUpdateEvent = { id: accountId, isConnected };

                    enqueue('update', update);
                });

                subscription.known.forEach((isConnected, accountId) => {
                    if (knownIds.has(accountId)) {
                        emitted.set(accountId, isConnected);
                    }
                });

                const knownMap = subscription.known;
                const pendingAccounts = accounts.filter(account => !knownMap.has(account.id));
                const pendingIds = subscription.isComplete ? [] : pendingAccounts.map(account => account.id);
                const snapshot: ProviderStreamSnapshotEvent = {
                    providers: accounts.map((account) => {
                        const isConnected = knownMap.get(account.id) === true;

                        return toProviderSummary(account, isConnected);
                    }),
                    pendingIds,
                };

                enqueue('snapshot', snapshot);

                if (!subscription.isComplete) {
                    const abortedUndefined = abort.promise.then(() => undefined);
                    const finalConnected = await Promise.race([
                        subscription.done,
                        abortedUndefined,
                    ]);

                    if (finalConnected === undefined || abort.isAborted()) {
                        return;
                    }

                    accounts.forEach((account) => {
                        const isConnected = finalConnected.includes(account.id);

                        if (emitted.get(account.id) !== isConnected) {
                            emitted.set(account.id, isConnected);
                            const update: ProviderStreamUpdateEvent = { id: account.id, isConnected };

                            enqueue('update', update);
                        }
                    });
                }

                enqueue('done', {});
                await writeChain;
            } catch {
                if (!abort.isAborted()) {
                    const serializedError = JSON.stringify({ error: 'The providers could not be loaded.' });

                    await stream.writeSSE({ event: 'error', data: serializedError })
                        .catch(() => undefined);
                }
            } finally {
                subscription?.unsubscribe();
                abort.dispose();
            }
        });
    });

    routes.patch('/api/providers/accounts/:id', async (context) => {
        const accountId = context.req.param('id');
        const baseProvider = baseProviderOf(accountId);

        if (baseProvider === undefined || !options.providers.available.includes(baseProvider) || options.providers.renameAccount === undefined) {
            return context.json(UNKNOWN_PROVIDER, 404);
        }

        const payload: unknown = await context.req.json()
            .catch(() => undefined);
        const rawLabel = (payload as { label?: unknown } | undefined)?.label;

        if (typeof rawLabel !== 'string') {
            return context.json({ error: 'Send a JSON body with a label.' }, 400);
        }

        const cleanLabel = normalizeProviderAccountLabel(rawLabel) ?? '';

        if (accountId !== baseProvider && cleanLabel === '') {
            return context.json({ error: 'Additional accounts need a non-empty name.' }, 400);
        }

        const updated = await options.providers.renameAccount(accountId, cleanLabel);

        if (updated === undefined) {
            return context.json(UNKNOWN_PROVIDER, 404);
        }

        const connected = await connectedProviders.read();
        const summary: ProviderChoiceSummary = {
            id: updated.id,
            ...(updated.baseProvider === updated.id ? {} : { baseProvider: updated.baseProvider }),
            ...(updated.accountLabel === undefined ? {} : { accountLabel: updated.accountLabel }),
            ...(updated.isAdditionalAccount ? { isAdditionalAccount: true } : {}),
            label: updated.label,
            isConnected: connected.includes(updated.id),
        };

        return context.json(summary);
    });

    routes.post('/api/providers/disconnect', async (context) => {
        const payload: unknown = await context.req.json()
            .catch(() => undefined);
        const requested = (payload as { provider?: unknown } | undefined)?.provider;
        const baseProvider = typeof requested === 'string' ? baseProviderOf(requested) : undefined;

        if (typeof requested !== 'string' || baseProvider === undefined || !options.providers.available.includes(baseProvider) || options.providers.disconnect === undefined) {
            return context.json(UNKNOWN_PROVIDER, 400);
        }

        try {
            const disconnected = await options.providers.disconnect(requested);

            if (!disconnected) {
                console.warn(`Provider disconnect failed for ${requested}: provider busy.`);

                return context.json({ error: 'This provider is busy. Stop its work or wait for it to finish and try again.' }, 409);
            }

            return context.json({ ok: true });
        } catch (error) {
            const reason = error instanceof ProviderDisconnectError ? error.reason : 'unexpected';
            const failure = DISCONNECT_FAILURES[reason];

            // Provider IDs and fixed reasons keep CLI output out of the logs.
            console.warn(`Provider disconnect failed for ${requested}: ${reason}.`);

            return context.json({ error: failure.message }, failure.status);
        }
    });

    // The plan usage of the connected providers, read through their CLIs. It can take several seconds.
    routes.get('/api/providers/usage', async (context) => {
        if (options.providers.usage === undefined) {
            return context.json([]);
        }

        try {
            const usage = await options.providers.usage();

            return context.json(usage);
        } catch {
            return context.json(USAGE_NOT_READ, 500);
        }
    });

    // Streams each connected provider's plan usage as soon as its CLI finishes, prioritizing the active chat's provider.
    routes.get('/api/providers/usage/stream', (context) => {
        const requestSignal = context.req.raw.signal;
        const priority = context.req.query('priority');
        const shouldRefreshEmpty = context.req.query('refresh') === '1';

        return streamSSE(context, async (stream) => {
            const abort = createStreamAbort(stream, requestSignal);

            if (abort.isAborted()) {
                abort.dispose();

                return;
            }

            let writeChain = Promise.resolve();
            const enqueue = (eventName: string, data: unknown): void => {
                if (abort.isAborted()) {
                    return;
                }

                const serialized = JSON.stringify(data);

                writeChain = writeChain.then(() => stream.writeSSE({ event: eventName, data: serialized }))
                    .catch(() => undefined);
            };

            try {
                if (options.providers.usageStream === undefined && options.providers.usage === undefined) {
                    const emptyPlan: ProviderUsageStreamPlanEvent = { providers: [] };

                    enqueue('plan', emptyPlan);
                    enqueue('done', {});
                    await writeChain;

                    return;
                }

                if (options.providers.usageStream !== undefined) {
                    const readConnected = connectedProviders.read();
                    const abortedUndefined = abort.promise.then(() => undefined);
                    const connected = await Promise.race([
                        readConnected,
                        abortedUndefined,
                    ]);

                    if (connected === undefined || abort.isAborted()) {
                        return;
                    }

                    const ordered = priority !== undefined && connected.includes(priority)
                        ? [priority, ...connected.filter(provider => provider !== priority)]
                        : connected;
                    const plan: ProviderUsageStreamPlanEvent = {
                        providers: ordered.map(provider => ({
                            provider,
                            ...accountMetaOf(options, provider),
                            label: labelOf(options, provider),
                        })),
                    };

                    enqueue('plan', plan);

                    const streaming = options.providers.usageStream(
                        ordered,
                        (summary) => {
                            enqueue('usage', summary);
                        },
                        { refreshEmpty: shouldRefreshEmpty },
                    );

                    await Promise.race([streaming, abort.promise]);

                    if (abort.isAborted()) {
                        return;
                    }
                } else if (options.providers.usage !== undefined) {
                    const readUsage = options.providers.usage();
                    const abortedUndefined = abort.promise.then(() => undefined);
                    const summaries = await Promise.race([
                        readUsage,
                        abortedUndefined,
                    ]);

                    if (summaries === undefined || abort.isAborted()) {
                        return;
                    }

                    const ordered = priority !== undefined
                        ? [...summaries.filter(summary => summary.provider === priority), ...summaries.filter(summary => summary.provider !== priority)]
                        : summaries;
                    const plan: ProviderUsageStreamPlanEvent = {
                        providers: ordered.map(summary => ({
                            provider: summary.provider,
                            ...(summary.baseProvider === undefined ? {} : { baseProvider: summary.baseProvider }),
                            ...(summary.accountLabel === undefined ? {} : { accountLabel: summary.accountLabel }),
                            label: summary.label,
                        })),
                    };

                    enqueue('plan', plan);
                    ordered.forEach((summary) => {
                        enqueue('usage', summary);
                    });
                }

                enqueue('done', {});
                await writeChain;
            } catch {
                enqueue('error', USAGE_NOT_READ);
                await writeChain;
            } finally {
                abort.dispose();
            }
        });
    });

    // The plan usage of the provider the bot runs on now, for the line under the message box.
    routes.get('/api/bots/:id/usage', async (context) => {
        const botId = context.req.param('id');
        const isKnownBot = await options.hasBot(botId);

        if (!isKnownBot) {
            return context.json(BOT_NOT_FOUND, 404);
        }

        try {
            const provider = await options.providers.providerFor(botId);

            if (options.providers.isDisconnected?.(provider) === true) {
                return context.json({ provider, ...accountMetaOf(options, provider), label: labelOf(options, provider), isDisconnected: true, hasSource: false, windows: [] });
            }

            const botSummary = await summarize(options, botId);
            const live = options.getLiveRuntime?.(botId);
            const useLive = live !== undefined && live.provider === provider;
            const rawModel = useLive ? live.model ?? live.requestedModel ?? botSummary.model : botSummary.model;
            const baseProvider = baseProviderOf(provider);
            const brandLabel = baseProvider === undefined ? botSummary.label : PROVIDER_LABELS[baseProvider];
            const activeModel = shortModelName(rawModel, brandLabel, botSummary.modelOptions);
            const activeEffort = useLive ? live.effort : botSummary.selectedEffort;
            const usageSummary = await options.providers.usageOf?.(provider);
            const base = usageSummary ?? { provider, ...accountMetaOf(options, provider), label: labelOf(options, provider), hasSource: false, windows: [] };

            return context.json({
                ...base,
                ...(activeModel === null ? {} : { activeModel }),
                ...(activeEffort === null ? {} : { activeEffort }),
            });
        } catch {
            return context.json(USAGE_NOT_READ, 500);
        }
    });

    // What typing / in the message box shows. The CLI commands follow the provider the bot uses now.
    routes.get('/api/bots/:id/commands', async (context) => {
        const botId = context.req.param('id');
        const isKnownBot = await options.hasBot(botId);

        if (!isKnownBot) {
            return context.json(BOT_NOT_FOUND, 404);
        }

        const commands = await options.listSlashCommands?.(botId) ?? [];

        return context.json(commands);
    });

    routes.get('/api/bots/:id/provider', async (context) => {
        const botId = context.req.param('id');
        const isKnownBot = await options.hasBot(botId);

        if (!isKnownBot) {
            return context.json(BOT_NOT_FOUND, 404);
        }

        // The chat page asks this when it opens. The CLI starts to list its commands now, so they are there when the owner types /.
        void options.listSlashCommands?.(botId)
            .catch(() => undefined);

        const summary = await summarize(options, botId);

        return context.json(summary);
    });

    routes.put('/api/bots/:id/provider', async (context) => {
        const botId = context.req.param('id');
        const isKnownBot = await options.hasBot(botId);

        if (!isKnownBot) {
            return context.json(BOT_NOT_FOUND, 404);
        }

        const payload: unknown = await context.req.json()
            .catch(() => undefined);
        const requested = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>).provider : undefined;

        if (typeof requested !== 'string') {
            return context.json(INVALID_BODY, 400);
        }

        const baseProvider = baseProviderOf(requested);

        if (!isProviderAccountId(requested) || baseProvider === undefined || !options.providers.available.includes(baseProvider)) {
            return context.json(UNKNOWN_PROVIDER, 400);
        }

        // A provider the last check saw connected is accepted at once. Otherwise it may have been connected since, so it is checked again.
        const knownConnected = connectedProviders.last()
            ?.includes(requested) === true;
        const checked = knownConnected ? undefined : await connectedProviders.check();

        if (!knownConnected && checked?.includes(requested) !== true) {
            return context.json(NOT_CONNECTED, 400);
        }

        await options.providers.setProvider(botId, requested);
        const summary = await summarize(options, botId);

        return context.json(summary);
    });

    routes.put('/api/bots/:id/provider/permission-mode', async (context) => {
        const botId = context.req.param('id');
        const isKnownBot = await options.hasBot(botId);

        if (!isKnownBot) {
            return context.json(BOT_NOT_FOUND, 404);
        }

        const payload: unknown = await context.req.json()
            .catch(() => undefined);
        const mode = (payload as { mode?: unknown } | undefined)?.mode;

        if (!isPermissionMode(mode)) {
            return context.json(INVALID_PERMISSION_MODE, 400);
        }

        await options.permissionModes.set(botId, mode);
        const summary = await summarize(options, botId);

        return context.json(summary);
    });

    routes.put('/api/bots/:id/provider/model', async (context) => {
        const botId = context.req.param('id');
        const isKnownBot = await options.hasBot(botId);

        if (!isKnownBot) {
            return context.json(BOT_NOT_FOUND, 404);
        }

        const provider = await options.providers.providerFor(botId);
        const baseProvider = baseProviderOf(provider);

        if (options.providers.isDisconnected?.(provider) === true) {
            return context.json(NOT_CONNECTED, 400);
        }

        const catalog = options.modelCatalogs?.get(provider);

        if (baseProvider !== 'claude' && (catalog === undefined || catalog.models.length === 0)) {
            return context.json(NO_MODEL_OPTIONS, 400);
        }

        const payload: unknown = await context.req.json()
            .catch(() => undefined);
        const fields = typeof payload === 'object' && payload !== null && !Array.isArray(payload) ? payload as Record<string, unknown> : undefined;

        if (fields === undefined || (fields.model === undefined && fields.effort === undefined)) {
            return context.json({ error: 'Send a model or effort choice.' }, 400);
        }

        if (baseProvider === 'claude') {
            const refusal = await saveClaudeChoice(options, botId, provider, fields);

            if (refusal !== undefined) {
                return context.json(refusal, 400);
            }

            await options.onModelChoiceChanged?.(botId);

            const claudeSummary = await summarize(options, botId);

            return context.json(claudeSummary);
        }

        if (catalog === undefined) {
            return context.json(NO_MODEL_OPTIONS, 400);
        }

        if (fields.model !== undefined && fields.model !== null && typeof fields.model !== 'string') {
            return context.json(INVALID_MODEL_CHOICE, 400);
        }

        if (fields.effort !== undefined && fields.effort !== null && typeof fields.effort !== 'string') {
            return context.json(INVALID_EFFORT_CHOICE, 400);
        }

        const stored = await options.modelStore.getProviderChoice(botId, provider);
        const model = fields.model === undefined ? stored?.model ?? null : fields.model;
        const storedDefaultIsOffered = stored?.defaultModel !== null && stored?.defaultModel !== undefined
            && catalog.models.some(option => option.id === stored.defaultModel);
        const defaultModel = storedDefaultIsOffered ? stored.defaultModel : catalog.defaultModel;
        const selectedModel = model ?? defaultModel;
        const selectedOption = catalog.models.find(option => option.id === selectedModel);

        if (model !== null && selectedOption === undefined) {
            return context.json(INVALID_MODEL_CHOICE, 400);
        }

        const effort = fields.effort === undefined ? stored?.effort ?? null : fields.effort;

        if (effort !== null && selectedOption?.efforts.includes(effort) !== true) {
            return context.json(INVALID_EFFORT_CHOICE, 400);
        }

        const defaultEffort = [selectedOption?.defaultEffort, stored?.defaultEffort, catalog.defaultEffort]
            .find(candidate => candidate !== null && candidate !== undefined && selectedOption?.efforts.includes(candidate)) ?? null;

        await options.modelStore.setProviderChoice(botId, provider, {
            model,
            effort,
            defaultModel,
            defaultEffort,
        });
        await options.onModelChoiceChanged?.(botId);
        const summary = await summarize(options, botId);

        return context.json(summary);
    });

    // The sign-in runs in the chat of the setup bot, as it does for a provider the owner connects there.
    // A provider in the body goes straight to its sign-in. Setting addAccount or accountLabel starts a named extra account.
    routes.post('/api/providers/connect', async (context) => {
        const payload: unknown = await context.req.json()
            .catch(() => undefined);
        const body = payload as { provider?: unknown; accountLabel?: unknown; addAccount?: unknown } | undefined;
        const requested = body?.provider;
        const picked = typeof requested === 'string' && isProviderId(requested) && options.providers.available.includes(requested) ? requested : undefined;

        if (requested !== undefined && picked === undefined) {
            return context.json(UNKNOWN_PROVIDER, 400);
        }

        const rawLabel = body?.accountLabel;

        if (rawLabel !== undefined && typeof rawLabel !== 'string') {
            return context.json({ error: 'Send a valid account label.' }, 400);
        }

        const accountLabel = normalizeProviderAccountLabel(rawLabel);
        const addAccount = body?.addAccount === true;

        if (addAccount && picked === undefined) {
            return context.json(UNKNOWN_PROVIDER, 400);
        }

        const connectOptions = addAccount || accountLabel !== undefined
            ? { ...(accountLabel === undefined ? {} : { accountLabel }), ...(addAccount ? { addAccount: true } : {}) }
            : undefined;
        const accountId = connectOptions === undefined
            ? await options.providers.offerProviders(picked)
            : await options.providers.offerProviders(picked, connectOptions);
        const response: ProviderConnectResponse = {
            botId: options.setupBotId,
            ...(typeof accountId === 'string' ? { accountId } : {}),
        };

        return context.json(response);
    });

    return routes;
}

export { createProviderRoutes, modelFor };
export type { LiveTurnRuntimeInfo, ProviderRoutesOptions };
