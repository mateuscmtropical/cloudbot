import { chmodSync, mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

import type { ProviderUsageWindow } from '../../shared/providerTypes.ts';
import { ClaudeCliEngine } from '../agent/ClaudeCliEngine.ts';
import { CodexEngine } from '../agent/CodexEngine.ts';
import { AGENT_TURN_ROOT } from '../agent/createLoopbackToolServer.ts';
import type { LoopbackToolServer } from '../agent/createLoopbackToolServer.ts';
import { readAgyModelCatalog } from '../agent/readAgyModelCatalog.ts';
import type { AppProxy } from '../apps/AppProxy.ts';
import { getClaudeAuthStatus } from '../claudeAuth/getClaudeAuthStatus.ts';
import type { ClaudeAuthStatus } from '../claudeAuth/getClaudeAuthStatus.ts';
import { getClaudeModelCatalog } from '../claudeAuth/getClaudeModelCatalog.ts';
import { getClaudeUsageData, getClaudeUsageText } from '../claudeAuth/getClaudeUsage.ts';
import { signOutClaude } from '../claudeAuth/signOutClaude.ts';
import { startClaudeLogin } from '../claudeAuth/startClaudeLogin.ts';
import type { ClaudeLoginSession } from '../claudeAuth/startClaudeLogin.ts';
import { getCodexUsage } from '../codexAuth/getCodexUsage.ts';
import type { ProviderApiKey, ProviderMethod, ProviderSignIn } from '../setup/SetupConversation.ts';
import { API_KEY_NAME } from '../setup/SetupConversation.ts';
import type { ProviderAccountRecord, ProviderAccountStore } from '../store/ProviderAccountStore.ts';
import type { KeyProxy } from '../vault/KeyProxy.ts';
import { startKeyProxy } from '../vault/KeyProxy.ts';
import type { Vault } from '../vault/Vault.ts';
import { CliModelList } from './CliModelList.ts';
import type { ProviderModelCatalogs } from './ProviderModelCatalogs.ts';
import type { ProviderEngine } from './ProviderRunner.ts';
import { parseAgyUsage, parseClaudeUsage, parseClaudeUsageData, parseCodexRateLimits, parseCopilotUsage, parseKimiUsage } from './ProviderUsage.ts';
import type { UsageSource } from './ProviderUsage.ts';
import { BEARER, PLACEHOLDER_KEY, checkKeyAt, methodRunner } from './acpProviders.ts';
import type { AcpAccountRuntime, AcpProviders } from './acpProviders.ts';
import { createChatgptSignIn } from './chatgptSignIn.ts';
import { readAgyCommands } from './cliCommands.ts';
import type { ProviderAccountChoiceInfo } from './createProviderTools.ts';
import { getProviderUsageBody, runProviderAction } from './getProviderUsageBody.ts';
import {
    accountApiKeySecretName,
    baseProviderOf,
    claudeAccountConfigDir,
    codexAccountHomeDir,
    fallbackProviderAccountLabel,
    formatProviderAccountLabel,
    isPrimaryProviderAccount,
    nextProviderAccountId,
    normalizeProviderAccountLabel,
    parseProviderAccountId,
} from './providerAccounts.ts';
import type { ProviderAccountId } from './providerAccounts.ts';
import type { ProviderId } from './providerIds.ts';

interface ProviderAccountManagerOptions {
    store: ProviderAccountStore;
    vault: Vault;
    dataDir: string;
    agentUser: string | undefined;
    nodeEnv: string | undefined;
    claudePath: string | undefined;
    codexPath: string | undefined;
    baseEnvironment: Record<string, string>;
    loopback: LoopbackToolServer;
    appProxy: AppProxy;
    modelCatalogs: ProviderModelCatalogs;
    acpProviders: AcpProviders;
    availableBaseProviders: ProviderId[];
    methodFor: (accountId: ProviderAccountId) => Promise<ProviderMethod | undefined>;
    isDisconnected: (accountId: ProviderAccountId) => boolean;
}

interface ExtraClaudeRuntime {
    kind: 'claude';
    id: ProviderAccountId;
    slug: string;
    configDir: string;
    environment: Record<string, string>;
    authOptions: { claudePath: string; agentUser?: string; configDir: string };
    models: CliModelList;
    engine: ProviderEngine;
    usageSource: UsageSource;
    proxy?: KeyProxy | undefined;
    offerModels: () => Promise<void>;
    activateApiKey: () => Promise<void>;
    deactivateApiKey: () => void;
    close: () => Promise<void>;
}

interface ExtraChatgptRuntime {
    kind: 'chatgpt';
    id: ProviderAccountId;
    slug: string;
    engine: ProviderEngine;
    signIn: ProviderSignIn;
    apiKey: ProviderApiKey;
    usageSource: UsageSource;
    forgetStatus: () => void;
    close: () => Promise<void>;
}

interface ExtraAcpRuntime {
    kind: 'acp';
    id: ProviderAccountId;
    slug: string;
    provider: ProviderId;
    runtime: AcpAccountRuntime;
    agyModels?: CliModelList | undefined;
    usageSource?: UsageSource | undefined;
    close: () => Promise<void>;
}

type ExtraAccountRuntime = ExtraClaudeRuntime | ExtraChatgptRuntime | ExtraAcpRuntime;

const OPENAI_KEY_NAME = 'OPENAI_API_KEY';
const CHATGPT_STATUS_CACHE_MS = 5 * 60 * 1000;

function ensurePrivateFolder(folderPath: string): void {
    mkdirSync(folderPath, { recursive: true, mode: 0o700 });
    chmodSync(folderPath, 0o700);
}

// Manages persisted provider account metadata and isolated runtimes (engines, auth, usage, proxies)
// for every additional account alongside the primary legacy provider connections.
class ProviderAccountManager {
    private readonly options: ProviderAccountManagerOptions;
    private readonly records = new Map<ProviderAccountId, ProviderAccountRecord>();
    private readonly runtimes = new Map<ProviderAccountId, ExtraAccountRuntime>();

    constructor(options: ProviderAccountManagerOptions) {
        this.options = options;
    }

    async start(): Promise<void> {
        const stored = await this.options.store.list();

        stored.forEach((record) => {
            this.records.set(record.id, record);
        });

        const extras = stored.filter(record => !isPrimaryProviderAccount(record.id));
        const builds = extras.map(async (record) => {
            const runtime = await this.ensureRuntime(record.id, record.label);

            if (runtime?.kind === 'claude' && record.method === 'apiKey') {
                await runtime.activateApiKey();
            }
        });

        await Promise.all(builds);
    }

    listPersistedExtras(): Promise<Array<{ id: ProviderAccountId; provider: ProviderId; label: string; method: string | null }>> {
        const extras = [...this.records.values()]
            .filter(record => !isPrimaryProviderAccount(record.id))
            .flatMap((record) => {
                const provider = baseProviderOf(record.id);

                return provider === undefined ? [] : [{ id: record.id, provider, label: record.label, method: record.method }];
            });

        return Promise.resolve(extras);
    }

    listAccounts(): Promise<ProviderAccountChoiceInfo[]> {
        const accounts: ProviderAccountChoiceInfo[] = [];

        this.options.availableBaseProviders.forEach((baseProvider) => {
            const primaryRecord = this.records.get(baseProvider);
            const primaryLabel = normalizeProviderAccountLabel(primaryRecord?.label);

            accounts.push({
                id: baseProvider,
                baseProvider,
                label: formatProviderAccountLabel(baseProvider, primaryLabel),
                ...(primaryLabel === undefined ? {} : { accountLabel: primaryLabel }),
                isAdditionalAccount: false,
            });

            const extraRecords = [...this.records.values()]
                .filter(record => record.provider === baseProvider && record.id !== baseProvider);

            extraRecords.forEach((extra) => {
                const accountLabel = normalizeProviderAccountLabel(extra.label);

                accounts.push({
                    id: extra.id,
                    baseProvider,
                    label: formatProviderAccountLabel(baseProvider, accountLabel),
                    ...(accountLabel === undefined ? {} : { accountLabel }),
                    isAdditionalAccount: true,
                });
            });
        });

        return Promise.resolve(accounts);
    }

    accountLabelFor(accountId: ProviderAccountId): string | undefined {
        const stored = this.records.get(accountId);

        return normalizeProviderAccountLabel(stored?.label);
    }

    labelFor(accountId: ProviderAccountId): string {
        const parsed = parseProviderAccountId(accountId);

        if (parsed === undefined) {
            return accountId;
        }

        const stored = this.records.get(accountId);

        if (stored !== undefined) {
            return formatProviderAccountLabel(parsed.provider, stored.label);
        }

        return parsed.isPrimary
            ? formatProviderAccountLabel(parsed.provider, undefined)
            : fallbackProviderAccountLabel(accountId);
    }

    async renameAccount(accountId: ProviderAccountId, rawLabel: string): Promise<ProviderAccountChoiceInfo | undefined> {
        const parsed = parseProviderAccountId(accountId);

        if (parsed === undefined || !this.options.availableBaseProviders.includes(parsed.provider)) {
            return undefined;
        }

        const cleanLabel = normalizeProviderAccountLabel(rawLabel) ?? '';

        if (parsed.isPrimary) {
            if (cleanLabel === '') {
                await this.options.store.remove(accountId);
                this.records.delete(accountId);
            } else {
                const saved = await this.options.store.save({ id: accountId, provider: parsed.provider, label: cleanLabel });

                this.records.set(accountId, saved);
            }

            return {
                id: accountId,
                baseProvider: parsed.provider,
                label: formatProviderAccountLabel(parsed.provider, cleanLabel || undefined),
                ...(cleanLabel === '' ? {} : { accountLabel: cleanLabel }),
                isAdditionalAccount: false,
            };
        }

        if (cleanLabel === '') {
            return undefined;
        }

        const updated = await this.options.store.rename(accountId, cleanLabel);

        if (updated === undefined) {
            return undefined;
        }

        this.records.set(accountId, updated);

        return {
            id: updated.id,
            baseProvider: parsed.provider,
            label: formatProviderAccountLabel(parsed.provider, cleanLabel),
            accountLabel: cleanLabel,
            isAdditionalAccount: true,
        };
    }

    hasAccount(accountId: ProviderAccountId): boolean {
        return isPrimaryProviderAccount(accountId) || this.records.has(accountId);
    }

    async prepareNewAccount(provider: ProviderId, requestedLabel?: string): Promise<{ id: ProviderAccountId; label: string }> {
        // Close any stale runtime left behind by an abandoned "+ Account" flow before creating a fresh one.
        await this.evictUnpersistedRuntimes();

        const existingForProvider = [...this.records.values()].filter(record => record.provider === provider && record.id !== provider);
        const existingIds = [...this.records.keys()];
        const defaultNumber = existingForProvider.length + 2;
        const label = normalizeProviderAccountLabel(requestedLabel) ?? `Account ${String(defaultNumber)}`;
        const id = nextProviderAccountId(provider, label, existingIds);

        await this.ensureRuntime(id, label);

        return { id, label };
    }

    private async evictUnpersistedRuntimes(): Promise<void> {
        const staleEntries = [...this.runtimes.entries()].filter(([id]) => !this.records.has(id));
        const closing = staleEntries.map(async ([id, runtime]) => {
            this.runtimes.delete(id);
            await runtime.close();
        });

        await Promise.all(closing);
    }

    async onAccountConnected(account: { id: ProviderAccountId; provider: ProviderId; label: string; method: string }): Promise<void> {
        const saved = await this.options.store.save({
            id: account.id,
            provider: account.provider,
            label: account.label,
            method: account.method,
        });

        this.records.set(account.id, saved);
        const runtime = await this.ensureRuntime(account.id, account.label);

        if (runtime?.kind === 'claude') {
            if (account.method === 'apiKey') {
                await runtime.activateApiKey();
            } else {
                runtime.deactivateApiKey();
            }

            runtime.models.forget();
            void runtime.offerModels();
        }
    }

    async onAccountDisconnected(accountId: ProviderAccountId): Promise<void> {
        const parsed = parseProviderAccountId(accountId);
        const runtime = this.runtimes.get(accountId);

        this.runtimes.delete(accountId);
        this.records.delete(accountId);
        await this.options.store.remove(accountId);
        await runtime?.close();

        if (parsed !== undefined && !parsed.isPrimary && parsed.accountSlug !== undefined && this.options.agentUser === undefined) {
            await this.removeLocalCredentialsFolder(parsed.provider, parsed.accountSlug);
        }
    }

    engineFor(accountId: ProviderAccountId): ProviderEngine | undefined {
        const runtime = this.runtimes.get(accountId);

        if (runtime === undefined) {
            return undefined;
        }

        return runtime.kind === 'acp' ? runtime.runtime.engine : runtime.engine;
    }

    signInFor(accountId: ProviderAccountId): ProviderSignIn | undefined {
        const runtime = this.runtimes.get(accountId);

        if (runtime === undefined || runtime.kind === 'claude') {
            return undefined;
        }

        return runtime.kind === 'acp' ? runtime.runtime.signIn : runtime.signIn;
    }

    apiKeyFor(accountId: ProviderAccountId): ProviderApiKey | undefined {
        const runtime = this.runtimes.get(accountId);

        if (runtime === undefined || runtime.kind === 'claude') {
            return undefined;
        }

        return runtime.kind === 'acp' ? runtime.runtime.apiKey : runtime.apiKey;
    }

    usageSourceFor(accountId: ProviderAccountId): UsageSource | undefined {
        return this.runtimes.get(accountId)?.usageSource;
    }

    startClaudeLoginFor(accountId: ProviderAccountId): ClaudeLoginSession {
        const runtime = this.runtimes.get(accountId);

        if (runtime?.kind !== 'claude') {
            throw new Error(`No Claude account runtime for ${accountId}.`);
        }

        return startClaudeLogin(runtime.authOptions);
    }

    claudeAuthStatusFor(accountId: ProviderAccountId): Promise<ClaudeAuthStatus> {
        const runtime = this.runtimes.get(accountId);

        if (runtime?.kind !== 'claude') {
            return Promise.resolve({ isLoggedIn: false });
        }

        return getClaudeAuthStatus(runtime.authOptions);
    }

    signOutClaudeFor(accountId: ProviderAccountId): Promise<void> {
        const runtime = this.runtimes.get(accountId);

        if (runtime?.kind !== 'claude') {
            return Promise.reject(new Error(`No Claude account runtime for ${accountId}.`));
        }

        return signOutClaude(runtime.authOptions);
    }

    forgetStatus(accountId: ProviderAccountId): void {
        const runtime = this.runtimes.get(accountId);

        if (runtime === undefined) {
            return;
        }

        if (runtime.kind === 'claude') {
            runtime.models.forget();
        } else if (runtime.kind === 'chatgpt') {
            runtime.forgetStatus();
        } else {
            runtime.runtime.forgetStatus();
            runtime.agyModels?.forget();
        }
    }

    async close(): Promise<void> {
        const closing = [...this.runtimes.values()].map(runtime => runtime.close());

        await Promise.all(closing);
        this.runtimes.clear();
    }

    private async ensureRuntime(accountId: ProviderAccountId, label: string): Promise<ExtraAccountRuntime | undefined> {
        const existing = this.runtimes.get(accountId);

        if (existing !== undefined) {
            return existing;
        }

        const parsed = parseProviderAccountId(accountId);

        if (parsed === undefined || parsed.isPrimary || parsed.accountSlug === undefined) {
            return undefined;
        }

        let created: ExtraAccountRuntime | undefined;

        if (parsed.provider === 'claude') {
            created = this.buildClaudeRuntime(accountId, parsed.accountSlug);
        } else if (parsed.provider === 'chatgpt') {
            created = await this.buildChatgptRuntime(accountId, parsed.accountSlug, label);
        } else {
            created = await this.buildAcpRuntime(accountId, parsed.provider, parsed.accountSlug, label);
        }

        if (created !== undefined) {
            this.runtimes.set(accountId, created);
        }

        return created;
    }

    private buildClaudeRuntime(accountId: ProviderAccountId, slug: string): ExtraClaudeRuntime {
        const { agentUser, claudePath, dataDir, loopback, modelCatalogs, nodeEnv, vault } = this.options;
        const configDir = claudeAccountConfigDir(dataDir, agentUser, slug);

        if (configDir === undefined) {
            throw new Error(`Could not resolve Claude config dir for ${accountId}.`);
        }

        if (agentUser === undefined) {
            ensurePrivateFolder(configDir);
        }

        const authOptions = {
            claudePath: claudePath ?? 'claude',
            ...(agentUser === undefined ? {} : { agentUser }),
            configDir,
        };
        const environment: Record<string, string> = {
            ...this.options.baseEnvironment,
            CLAUDE_CONFIG_DIR: configDir,
        };
        const runner = new ClaudeCliEngine({ loopback, pathToClaudeCodeExecutable: claudePath, environment, agentUser, nodeEnv });
        const models = new CliModelList(() => getClaudeModelCatalog(authOptions));
        const secretName = accountApiKeySecretName(API_KEY_NAME, accountId);

        const offerModels = async (): Promise<void> => {
            const revision = modelCatalogs.revision(accountId);
            const catalog = await models.read();

            if (catalog !== undefined) {
                modelCatalogs.setIfRevision(accountId, catalog, revision);
                modelCatalogs.setCommands(accountId, catalog.commands ?? [], revision);
            }
        };

        const runtime: ExtraClaudeRuntime = {
            kind: 'claude',
            id: accountId,
            slug,
            configDir,
            environment,
            authOptions,
            models,
            offerModels,
            usageSource: async (): Promise<ProviderUsageWindow[]> => {
                const data = await getClaudeUsageData(authOptions)
                    .catch(() => ({}));
                const windows = parseClaudeUsageData(data);

                if (windows.length > 0) {
                    return windows;
                }

                const text = await getClaudeUsageText(authOptions);

                return parseClaudeUsage(text);
            },
            activateApiKey: async () => {
                runtime.proxy ??= await startKeyProxy({ vault, secretName });
                environment.ANTHROPIC_BASE_URL = runtime.proxy.url;
                environment.ANTHROPIC_API_KEY = 'cloudbot-key-proxy';
            },
            deactivateApiKey: () => {
                delete environment.ANTHROPIC_BASE_URL;
                delete environment.ANTHROPIC_API_KEY;
            },
            engine: {
                runner,
                loadCommands: offerModels,
                isConnected: async () => {
                    if (this.options.isDisconnected(accountId)) {
                        return false;
                    }

                    const record = this.records.get(accountId);

                    if (record === undefined) {
                        return false;
                    }

                    const method = await this.options.methodFor(accountId) ?? record.method;

                    if (method === 'apiKey') {
                        const hasKey = vault.has(secretName);

                        if (hasKey) {
                            await runtime.activateApiKey();
                            void offerModels();
                        }

                        return hasKey;
                    }

                    const status = await getClaudeAuthStatus(authOptions)
                        .catch(() => ({ isLoggedIn: false }));

                    if (status.isLoggedIn) {
                        void offerModels();
                    }

                    return status.isLoggedIn;
                },
            },
            close: async () => {
                await runtime.proxy?.close();
            },
        };

        return runtime;
    }

    private async buildChatgptRuntime(accountId: ProviderAccountId, slug: string, label: string): Promise<ExtraChatgptRuntime | undefined> {
        const { agentUser, appProxy, codexPath, dataDir, loopback, modelCatalogs, vault } = this.options;

        if (codexPath === undefined) {
            return undefined;
        }

        const codexHome = codexAccountHomeDir(dataDir, slug, false);
        const codexKeyHome = codexAccountHomeDir(dataDir, slug, true);
        const accountEnv = agentUser === undefined ? undefined : { CLOUDBOT_PROVIDER_ACCOUNT: slug };
        const codexAuthOptions = {
            codexPath,
            codexHome,
            ...(agentUser === undefined ? {} : { agentUser }),
            ...(accountEnv === undefined ? {} : { environment: accountEnv }),
        };
        const displayLabel = formatProviderAccountLabel('chatgpt', label);
        const signIn = createChatgptSignIn({ ...codexAuthOptions, id: accountId, label: displayLabel });
        const secretName = accountApiKeySecretName(OPENAI_KEY_NAME, accountId);
        const keyProxy = await startKeyProxy({ vault, secretName, upstreamUrl: 'https://api.openai.com', keyHeader: BEARER });
        const agentOptions = agentUser ? { agentUser, imageRoot: AGENT_TURN_ROOT } : {};
        const subscriptionEngine = new CodexEngine({
            codexPath,
            codexHomeFor: () => codexHome,
            provider: accountId,
            loopback,
            callGates: appProxy,
            modelCatalogs,
            ...(accountEnv === undefined ? {} : { environment: accountEnv }),
            ...agentOptions,
        });
        const keyEngine = new CodexEngine({
            codexPath,
            codexHomeFor: () => codexKeyHome,
            provider: accountId,
            loopback,
            callGates: appProxy,
            modelCatalogs,
            ...agentOptions,
            apiKeyLogin: PLACEHOLDER_KEY,
            extraConfig: [`openai_base_url="${keyProxy.url}/v1"`],
            ...(agentUser ? { environment: { CLOUDBOT_CODEX_KEY_MODE: '1', CLOUDBOT_PROVIDER_ACCOUNT: slug } } : {}),
        });
        const runner = methodRunner(subscriptionEngine, keyEngine, () => this.options.methodFor(accountId));
        let checkedAt = 0;

        return {
            kind: 'chatgpt',
            id: accountId,
            slug,
            signIn,
            apiKey: {
                id: accountId,
                label: displayLabel,
                site: 'the OpenAI platform',
                secretName,
                checkKey: key => checkKeyAt('https://api.openai.com/v1/models', BEARER, key),
            },
            usageSource: async () => {
                const limits = await getCodexUsage(codexAuthOptions);

                return parseCodexRateLimits(limits);
            },
            forgetStatus: () => {
                checkedAt = 0;
            },
            engine: {
                runner,
                loadCommands: async () => {
                    await runner.loadCommands?.();
                },
                isConnected: async () => {
                    if (this.options.isDisconnected(accountId) || !this.records.has(accountId)) {
                        return false;
                    }

                    const revision = modelCatalogs.revision(accountId);

                    if (await this.options.methodFor(accountId) === 'apiKey') {
                        return vault.has(secretName);
                    }

                    if (Date.now() - checkedAt < CHATGPT_STATUS_CACHE_MS) {
                        return true;
                    }

                    const isSignedIn = await signIn.isSignedIn() === true;

                    if (modelCatalogs.revision(accountId) === revision) {
                        checkedAt = isSignedIn ? Date.now() : 0;
                    }

                    return isSignedIn;
                },
            },
            close: async () => {
                await keyProxy.close();
            },
        };
    }

    private async buildAcpRuntime(accountId: ProviderAccountId, provider: ProviderId, slug: string, label: string): Promise<ExtraAcpRuntime | undefined> {
        const { agentUser, acpProviders } = this.options;
        const agyModels = provider === 'gemini' && agentUser !== undefined
            ? new CliModelList(async () => {
                    const output = await runProviderAction('gemini', 'models', { agentUser, accountSlug: slug });

                    return readAgyModelCatalog(output);
                })
            : undefined;
        const readCommands = provider === 'gemini' && agentUser !== undefined
            ? async () => readAgyCommands(await runProviderAction('gemini', 'commands', { agentUser, accountSlug: slug }))
            : undefined;
        const runtime = await acpProviders.createAccount({
            accountId,
            accountLabel: label,
            agyModels,
            readAgyCommands: readCommands,
        });

        if (runtime === undefined) {
            return undefined;
        }

        let usageSource: UsageSource | undefined;

        if (agentUser !== undefined) {
            if (provider === 'gemini') {
                usageSource = async () => parseAgyUsage(await getProviderUsageBody('gemini', { agentUser, accountSlug: slug }));
            } else if (provider === 'copilot') {
                usageSource = async () => parseCopilotUsage(await getProviderUsageBody('copilot', { agentUser, accountSlug: slug }));
            } else if (provider === 'kimi') {
                usageSource = async () => parseKimiUsage(await getProviderUsageBody('kimi', { agentUser, accountSlug: slug }));
            }
        }

        return {
            kind: 'acp',
            id: accountId,
            slug,
            provider,
            runtime,
            agyModels,
            usageSource,
            close: runtime.close,
        };
    }

    private async removeLocalCredentialsFolder(provider: ProviderId, slug: string): Promise<void> {
        const { dataDir } = this.options;
        const targetDir = provider === 'claude'
            ? join(dataDir, 'claude-accounts', slug)
            : provider === 'chatgpt'
                ? join(dataDir, 'codex', 'accounts', slug)
                : join(dataDir, 'providers', provider, 'accounts', slug);

        await rm(targetDir, { recursive: true, force: true })
            .catch(() => undefined);
    }
}

export { ProviderAccountManager };
export type { ProviderAccountManagerOptions };
