import { z } from 'zod/v4';

import { tool } from '../agent/cloudbotTool.ts';
import type { CloudbotTool } from '../agent/createProfileToolServer.ts';
import { PROFILE_SERVER_NAME } from '../agent/createProfileToolServer.ts';
import type { ProviderUsageSummary } from '../../shared/providerTypes.ts';
import type { ConnectedProviders } from './ConnectedProviders.ts';
import { describeProviderUsage } from './ProviderUsage.ts';
import { baseProviderOf, fallbackProviderAccountLabel, isProviderAccountId } from './providerAccounts.ts';
import type { ProviderAccountId } from './providerAccounts.ts';
import { PROVIDER_LABELS } from './providerIds.ts';
import type { ProviderId } from './providerIds.ts';

interface ProviderToolResult {
    [key: string]: unknown;
    content: { type: 'text'; text: string }[];
    isError?: boolean;
}

interface ProviderAccountChoiceInfo {
    id: ProviderAccountId;
    baseProvider: ProviderId;
    label: string;
    accountLabel?: string | undefined;
    isAdditionalAccount: boolean;
}

interface ProviderConnectOptions {
    accountLabel?: string | undefined;
    addAccount?: boolean | undefined;
}

interface ProviderToolDependencies {
    // The base providers this server can run. A provider without its CLI is left out.
    available: ProviderId[];
    // Every primary provider plus any extra named accounts persisted on the server.
    listAccounts?: (() => Promise<ProviderAccountChoiceInfo[]>) | undefined;
    // Display label for a provider account, such as "Claude (Work)".
    labelFor?: ((provider: ProviderAccountId) => string) | undefined;
    // Account label alone, when set by the owner.
    accountLabelFor?: ((provider: ProviderAccountId) => string | undefined) | undefined;
    // Renames a primary or additional provider account.
    renameAccount?: ((accountId: ProviderAccountId, label: string) => Promise<ProviderAccountChoiceInfo | undefined>) | undefined;
    // Only the HTTP owner route calls disconnect. There is no tool for it.
    disconnect?: (provider: ProviderAccountId) => Promise<boolean>;
    isDisconnected?: (provider: ProviderAccountId) => boolean;
    connected: () => Promise<ProviderAccountId[]>;
    // Shared cache and progressive status tracker when wired by the server.
    connectedProviders?: ConnectedProviders | undefined;
    // Asks the CLIs now, without a kept answer. Without it, connected is asked.
    checkConnected?: (() => Promise<ProviderAccountId[]>) | undefined;
    providerFor: (botId: string) => Promise<ProviderAccountId>;
    setProvider: (botId: string, provider: ProviderAccountId) => Promise<void>;
    // Posts the provider list in the setup chat. A provider the owner already picked skips the list.
    // Returns the target account id when starting a new named account.
    offerProviders: (provider?: ProviderId, options?: ProviderConnectOptions) => Promise<string | undefined> | Promise<void>;
    // Goes up when a sign-in may have changed, so a kept answer about the connected providers is read again.
    connectionVersion?: (() => number) | undefined;
    // The plan usage of each connected provider account, read through its own CLI. Without it the usage is not offered.
    usage?: (() => Promise<ProviderUsageSummary[]>) | undefined;
    // Streams plan usage summaries as each provider finishes.
    usageStream?: ((providers: ProviderAccountId[], onSummary: (summary: ProviderUsageSummary) => void, options?: { refreshEmpty?: boolean }) => Promise<void>) | undefined;
    // The plan usage of one provider account. The chat asks for the provider of its bot alone, so no other CLI has to run.
    usageOf?: ((provider: ProviderAccountId) => Promise<ProviderUsageSummary | undefined>) | undefined;
}

const PROVIDER_LIST_TOOL_NAME = 'provider_list';
const PROVIDER_USE_TOOL_NAME = 'provider_use';
const PROVIDER_CONNECT_TOOL_NAME = 'provider_connect';
const PROVIDER_USAGE_TOOL_NAME = 'provider_usage';
const PROVIDER_TOOL_FULL_NAMES = [PROVIDER_LIST_TOOL_NAME, PROVIDER_USE_TOOL_NAME, PROVIDER_CONNECT_TOOL_NAME, PROVIDER_USAGE_TOOL_NAME].map(name => `mcp__${PROFILE_SERVER_NAME}__${name}`);

function textResult(text: string, isError = false): ProviderToolResult {
    const content = { type: 'text' as const, text };

    return isError ? { content: [content], isError: true } : { content: [content] };
}

function describeProvider(provider: ProviderAccountId, label: string, connected: ProviderAccountId[], current: ProviderAccountId): string {
    const state = connected.includes(provider) ? 'connected' : 'not connected';
    const mark = provider === current ? ', used by this bot' : '';

    return `${label} (${provider}, ${state}${mark})`;
}

// The bot id is fixed when the tools are built, so a bot can only change its own provider.
function createProviderTools(dependencies: ProviderToolDependencies, botId: string): CloudbotTool[] {
    const labelOf = (accountId: ProviderAccountId): string => dependencies.labelFor?.(accountId) ?? fallbackProviderAccountLabel(accountId);
    const listTool = tool(
        PROVIDER_LIST_TOOL_NAME,
        'List the AI providers and connected accounts this server supports, which ones are connected, and which one you run on. Use it when the owner asks about subscriptions, accounts or providers.',
        {},
        async (): Promise<ProviderToolResult> => {
            const connected = await dependencies.connected();
            const current = await dependencies.providerFor(botId);
            const accounts = dependencies.listAccounts === undefined
                ? dependencies.available.map(id => ({ id, label: PROVIDER_LABELS[id] }))
                : await dependencies.listAccounts();
            const lines = accounts.map(account => describeProvider(account.id, account.label, connected, current));

            return textResult(`Providers: ${lines.join(', ')}.`);
        },
    );
    const useTool = tool(
        PROVIDER_USE_TOOL_NAME,
        'Switch the AI provider or account you run on, when the owner asks for it. Pass an id from provider_list (such as "claude" or "claude--work"). The provider account must be connected. Never switch on your own to bypass a usage limit. The next message runs on it and starts a new conversation there.',
        {
            provider: z.string()
                .refine(isProviderAccountId, 'Choose a valid provider account id.'),
        },
        async ({ provider }): Promise<ProviderToolResult> => {
            const baseProvider = baseProviderOf(provider);

            if (baseProvider === undefined || !dependencies.available.includes(baseProvider)) {
                return textResult(`${labelOf(provider)} is not installed on this server.`, true);
            }

            const connected = await dependencies.connected();

            if (!connected.includes(provider)) {
                return textResult(`${labelOf(provider)} is not connected. Call provider_connect so the owner can sign in first.`, true);
            }

            await dependencies.setProvider(botId, provider);

            return textResult(`From the next message you run on ${labelOf(provider)}.`);
        },
    );
    const connectTool = tool(
        PROVIDER_CONNECT_TOOL_NAME,
        'Post the list of AI providers in the CloudBot setup chat, so the owner can sign in to another subscription or account. Tell the owner to open the CloudBot chat and pick one.',
        {},
        async (): Promise<ProviderToolResult> => {
            await dependencies.offerProviders();

            return textResult('The provider list is in the CloudBot chat. The owner picks one there and signs in on the provider page.');
        },
    );

    const usageTool = tool(
        PROVIDER_USAGE_TOOL_NAME,
        'Show how much of the plan limits the owner used at each connected provider account, such as the session and weekly limits, and when they reset. Use it when the owner asks how much of a plan is left. It only reads. A provider without a usage source says so.',
        {},
        async (): Promise<ProviderToolResult> => {
            if (dependencies.usage === undefined) {
                return textResult('Plan usage is not available on this server.', true);
            }

            try {
                const summaries = await dependencies.usage();
                const text = describeProviderUsage(summaries);

                return textResult(text);
            } catch {
                return textResult('Could not read the plan usage. Try again in a moment.', true);
            }
        },
    );

    return [listTool, useTool, connectTool, usageTool] as CloudbotTool[];
}

export { PROVIDER_TOOL_FULL_NAMES, createProviderTools };
export type { ProviderAccountChoiceInfo, ProviderConnectOptions, ProviderToolDependencies };
