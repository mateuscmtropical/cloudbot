import type { PermissionMode } from './permissionModes.ts';

// One AI provider account the server can run, and whether the owner connected it.
interface ProviderChoiceSummary {
    id: string;
    // The base provider id (such as "claude" or "gemini"). Defaults to id for primary accounts.
    baseProvider?: string | undefined;
    // The owner-chosen account label (such as "Personal" or "Work"), when set.
    accountLabel?: string | undefined;
    // True for an additional account created alongside the provider's primary connection.
    isAdditionalAccount?: boolean | undefined;
    label: string;
    isConnected: boolean;
}

// What a live CLI process is actually answering with when it differs from the saved chat choice.
interface LiveRuntimeSummary {
    // The real model reported by the CLI (or null if not reported yet).
    model: string | null;
    // The real effort active on the CLI (null means provider default).
    effort: string | null;
    // Short note explaining when the saved choice takes effect.
    note: string;
}

// The provider account a bot runs on.
interface BotProviderSummary {
    provider: string;
    baseProvider?: string | undefined;
    accountLabel?: string | undefined;
    label: string;
    // The model of the chat, or null for the default model of the provider.
    model: string | null;
    // The choices the current provider reported after a session, empty when it has no model selector.
    modelOptions: ProviderModelOptionSummary[];
    // The stored choice. Null means the provider default.
    selectedModel: string | null;
    selectedEffort: string | null;
    // Efforts reported for the selected model, or the provider default model.
    effortOptions: string[];
    // How freely the bot runs tools. It belongs to the bot, so it stays when the provider changes.
    permissionMode: PermissionMode;
    // Set while a live process runs on a different model or effort than the saved choice.
    liveRuntime?: LiveRuntimeSummary | undefined;
}

// One entry of the list that typing / opens: a skill of the bot, or a command of the CLI it runs on now.
interface SlashCommandSummary {
    name: string;
    description: string;
    kind: 'skill' | 'command';
}

interface ProviderModelOptionSummary {
    id: string;
    label: string;
    efforts: string[];
}

// What one kind of work runs on, such as routines, and what the owner can choose for it.
interface WorkKindSummary {
    disconnectedProviderLabel?: string;
    kind: string;
    label: string;
    // The owner's choice. Null follows the chat.
    provider: string | null;
    usedProvider: string;
    usedProviderLabel: string;
    // The real name when it is known, and null until the provider reported its default.
    usedModel: string | null;
    usedEffort: string | null;
    selectedModel: string | null;
    selectedEffort: string | null;
    // Empty when the work takes these from the chat or the provider lists no models yet.
    modelOptions: ProviderModelOptionSummary[];
    effortOptions: string[];
    // Null when every connected provider can run this work.
    allowedProviders: string[] | null;
    // The providers the owner may pick for this work. Only connected ones are listed.
    choosableProviders: string[];
    // The model options of each provider in choosableProviders, keyed by provider id.
    providerModels: Record<string, ProviderModelOptionSummary[]>;
}

// How much of one plan limit is used, such as the 5 hour or the weekly limit.
interface ProviderUsageWindow {
    label: string;
    usedPercent: number;
    // Epoch milliseconds when the CLI gives one, otherwise null.
    resetsAt: number | null;
    // The reset time as the CLI wrote it, for a CLI that gives no epoch time.
    resetsText: string | null;
}

// The plan usage of one connected provider account.
interface ProviderUsageSummary {
    isDisconnected?: boolean;
    provider: string;
    baseProvider?: string | undefined;
    accountLabel?: string | undefined;
    label: string;
    // Short name of the model really running now (or the saved choice before the first turn), when known.
    activeModel?: string | null | undefined;
    // Effort really running now (or the saved choice before the first turn), when known.
    activeEffort?: string | null | undefined;
    // False when CloudBot has no way to read the usage of this provider. True with no windows means that it could not be read now.
    hasSource: boolean;
    windows: ProviderUsageWindow[];
}

// The bot where the owner connects a provider. Its chat shows the sign-in.
interface ProviderConnectResponse {
    botId: string;
    accountId?: string | undefined;
}

// First event of GET /api/providers/stream: every account with its known state, plus the ids still being checked.
interface ProviderStreamSnapshotEvent {
    providers: ProviderChoiceSummary[];
    pendingIds: string[];
}

// Incremental event of GET /api/providers/stream as each provider's sign-in check finishes.
interface ProviderStreamUpdateEvent {
    id: string;
    isConnected: boolean;
}

// First event of GET /api/providers/usage/stream: the connected providers whose usage will stream in.
interface ProviderUsageStreamPlanEvent {
    providers: Array<{
        provider: string;
        baseProvider?: string | undefined;
        accountLabel?: string | undefined;
        label: string;
    }>;
}

export type {
    BotProviderSummary,
    LiveRuntimeSummary,
    ProviderChoiceSummary,
    ProviderConnectResponse,
    ProviderModelOptionSummary,
    ProviderStreamSnapshotEvent,
    ProviderStreamUpdateEvent,
    ProviderUsageStreamPlanEvent,
    ProviderUsageSummary,
    ProviderUsageWindow,
    SlashCommandSummary,
    WorkKindSummary,
};
