import { childPath } from '../childEnvironment.ts';
import { AcpEngine } from '../agent/AcpEngine.ts';
import type { AcpMidTurnMethod } from '../agent/AcpInbox.ts';
import { AgyEngine } from '../agent/AgyEngine.ts';
import type { AgentEvent } from '../agent/AgentEvent.ts';
import type { AgentRunner, TurnRequest } from '../agent/AgentRunner.ts';
import { signalProcessTree } from '../agent/ClaudeCliEngine.ts';
import type { SpawnFunction } from '../agent/ClaudeCliEngine.ts';
import { PROVIDER_AGENT_WRAPPER, wrapperAgentLaunch } from '../agent/codexAgentLaunch.ts';
import type { LoopbackToolServer } from '../agent/createLoopbackToolServer.ts';
import type { ProviderApiKey, ProviderApiKeyVariant, ProviderMethod, ProviderSignIn } from '../setup/SetupConversation.ts';
import { startKeyProxy } from '../vault/KeyProxy.ts';
import type { KeyHeader, KeyProxy } from '../vault/KeyProxy.ts';
import type { Vault } from '../vault/Vault.ts';
import { runCliLogout } from './runCliLogout.ts';
import { createCliSignIn } from './createCliSignIn.ts';
import type { ProviderEngine } from './ProviderRunner.ts';
import type { CliModelList } from './CliModelList.ts';
import type { CliCommand } from './cliCommands.ts';
import type { ProviderModelCatalogs } from './ProviderModelCatalogs.ts';
import { accountApiKeySecretName, acpAccountHomeDir, formatProviderAccountLabel, parseProviderAccountId } from './providerAccounts.ts';
import type { ProviderAccountId } from './providerAccounts.ts';
import type { ProviderId } from './providerIds.ts';

type AcpProviderId = Exclude<ProviderId, 'claude' | 'chatgpt'>;

interface AcpSignInSpec {
    site: string;
    // The ACP auth method that loads the cached sign-in, for an agent that needs one before a session.
    authMethodId?: string | undefined;
    headlessAuth?: boolean | undefined;
    needsCode?: boolean | undefined;
    optionLabel?: string | undefined;
    // True for a provider that needs no sign-in, like the free opencode models.
    isFree?: boolean | undefined;
    // True for the Gemini subscription, which signs in to the Antigravity CLI. Its status comes from the wrapper.
    usesAgy?: boolean | undefined;
}

interface AcpApiKeySpec {
    site: string;
    secretName: string;
    upstreamUrl: string;
    keyHeader: KeyHeader;
    // A cheap call that answers 401 or 403 for a wrong key.
    checkUrl: string;
    authMethodId?: string | undefined;
    headlessAuth?: boolean | undefined;
    // Google answers a wrong key with 400 API_KEY_INVALID instead of 401.
    badKeyStatus?: number | undefined;
    // The variables that point the CLI at the key proxy. The key the CLI sees is a placeholder.
    environment: (proxyUrl: string) => Record<string, string>;
    variants?: AcpApiKeyVariantSpec[] | undefined;
}

interface AcpApiKeyVariantSpec {
    method: ProviderMethod;
    label: string;
    site: string;
    checkUrl: string;
    action?: string | undefined;
    environment: (proxyUrl: string) => Record<string, string>;
}

interface AcpProviderSpec {
    id: AcpProviderId;
    label: string;
    // Folders the CLI loads its sign-in or config from, see AcpEngine. A question that names one is refused.
    // The session mode that asks before each tool, when the default mode does not.
    askModeId?: string | undefined;
    // The session modes for the owner's auto and yolo choices. A CLI without them takes flags in docker/cloudbot-provider.
    // ponytail: local mode has no wrapper, so a CLI without runModeIds stays in its asking mode there. Docker is the real target.
    runModeIds?: { auto: string; yolo: string } | undefined;
    // How the CLI takes a message in the middle of a prompt, see AcpInbox. OpenCode and Copilot say it themselves. The Gemini CLI
    // and Cursor end the running prompt when another comes, and Kimi and Vibe refuse it, so their messages wait for the next turn.
    midTurnMethod?: AcpMidTurnMethod | undefined;
    // See AcpEngine.
    workModeId?: string | undefined;
    answersCommandsEarly?: boolean | undefined;
    signIn?: AcpSignInSpec | undefined;
    apiKey?: AcpApiKeySpec | undefined;
}

interface AcpProvidersOptions {
    agentUser: string | undefined;
    vault: Vault;
    loopback: LoopbackToolServer;
    // The way each provider account was connected last, read when a turn starts.
    isDisconnected?: (provider: ProviderAccountId) => boolean;
    methodFor: (provider: ProviderAccountId) => Promise<ProviderMethod | undefined>;
    // A folder for the CLIs in local mode. Docker runs them as the agent user, in its own home.
    dataDir: string;
    // Local mode runs a CLI only when its absolute path is given, such as CLOUDBOT_GEMINI_PATH.
    localPaths: Partial<Record<AcpProviderId, string>>;
    modelCatalogs?: ProviderModelCatalogs | undefined;
    // The models agy lists for the primary account. Only Docker has it, since the Gemini subscription needs the wrapper.
    agyModels?: CliModelList | undefined;
    // Reads the slash commands of agy for the primary account, also only in Docker.
    readAgyCommands?: (() => Promise<CliCommand[]>) | undefined;
}

interface AcpAccountRuntime {
    id: ProviderAccountId;
    provider: AcpProviderId;
    engine: ProviderEngine;
    signIn?: ProviderSignIn | undefined;
    apiKey?: ProviderApiKey | undefined;
    forgetStatus: () => void;
    close: () => Promise<void>;
}

interface AcpAccountBuildOptions {
    accountId: ProviderAccountId;
    accountLabel?: string | undefined;
    agyModels?: CliModelList | undefined;
    readAgyCommands?: (() => Promise<CliCommand[]>) | undefined;
}

interface AcpProviders {
    engines: Partial<Record<ProviderId, ProviderEngine>>;
    signIns: ProviderSignIn[];
    apiKeys: ProviderApiKey[];
    available: ProviderId[];
    forgetStatus: (provider: ProviderId) => void;
    // Builds an isolated runtime for an additional account of an available ACP provider.
    createAccount: (account: AcpAccountBuildOptions) => Promise<AcpAccountRuntime | undefined>;
    close: () => Promise<void>;
}

const PLACEHOLDER_KEY = 'cloudbot-key-proxy';
const BEARER: KeyHeader = { name: 'authorization', prefix: 'Bearer ' };
// How long a sign-in check is trusted, so a turn does not start the CLI twice.
const STATUS_CACHE_MS = 5 * 60 * 1000;

type OpenCodeAccountProviderId = 'cloudbot-opencode-zen' | 'cloudbot-opencode-go';

function openCodeKeyEnvironment(proxyUrl: string, providerId: OpenCodeAccountProviderId, endpoint: string): Record<string, string> {
    const providerConfig = {
        env: ['OPENCODE_API_KEY'],
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: `${proxyUrl}${endpoint}` },
        models: {
            'cloudbot-default': {
                name: 'DeepSeek V4.1 Flash',
                modelID: 'deepseek-v4.1-flash',
            },
        },
    };
    const config = {
        permission: { '*': 'ask' },
        autoupdate: false,
        enabled_providers: [providerId],
        model: `${providerId}/cloudbot-default`,
        providers: { [providerId]: providerConfig },
    };

    return {
        OPENCODE_API_KEY: PLACEHOLDER_KEY,
        CLOUDBOT_KEY_PROXY_URL: proxyUrl,
        OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    };
}

// Each provider was checked against its real CLI, see docs/ARCHITECTURE.md. The local commands match the ones in
// docker/cloudbot-provider, which the Docker image runs instead.
const ACP_PROVIDERS: AcpProviderSpec[] = [
    {
        id: 'gemini',
        label: 'Gemini',
        askModeId: 'default',
        // The Gemini CLI has no real auto mode. Accepting edits is the closest, and commands still reach the review.
        runModeIds: { auto: 'autoEdit', yolo: 'yolo' },
        // Google refuses the Gemini CLI for a personal subscription now, so the sign-in runs the Antigravity CLI (agy).
        signIn: { site: 'Google', needsCode: true, usesAgy: true },
        apiKey: {
            site: 'Google AI Studio',
            secretName: 'GEMINI_API_KEY',
            upstreamUrl: 'https://generativelanguage.googleapis.com',
            keyHeader: { name: 'x-goog-api-key', prefix: '' },
            checkUrl: 'https://generativelanguage.googleapis.com/v1beta/models',
            badKeyStatus: 400,
            environment: proxyUrl => ({ GEMINI_API_KEY: PLACEHOLDER_KEY, GOOGLE_GEMINI_BASE_URL: proxyUrl }),
        },
    },
    {
        id: 'copilot',
        label: 'GitHub Copilot',
        // Its /plan leaves the session in the plan mode.
        workModeId: 'https://agentclientprotocol.com/protocol/session-modes#agent',
        signIn: { site: 'GitHub' },
    },
    {
        id: 'cursor',
        label: 'Cursor',
        signIn: { site: 'Cursor', authMethodId: 'cursor_login' },
    },
    {
        id: 'grok',
        label: 'Grok',
        midTurnMethod: 'interject',
        signIn: { site: 'xAI', authMethodId: 'cached_token', headlessAuth: true },
        apiKey: {
            site: 'the xAI console',
            secretName: 'XAI_API_KEY',
            upstreamUrl: 'https://api.x.ai',
            keyHeader: BEARER,
            checkUrl: 'https://api.x.ai/v1/models',
            authMethodId: 'xai.api_key',
            headlessAuth: true,
            environment: proxyUrl => ({ XAI_API_KEY: PLACEHOLDER_KEY, GROK_XAI_API_BASE_URL: `${proxyUrl}/v1` }),
        },
    },
    {
        id: 'mistral',
        label: 'Mistral',
        askModeId: 'ask',
        // Vibe does not offer its smart-approve agent over ACP. Accepting edits is the closest, and commands still reach the review.
        runModeIds: { auto: 'accept-edits', yolo: 'auto-approve' },
        signIn: { site: 'Mistral AI Studio' },
        apiKey: {
            site: 'Mistral AI Studio',
            secretName: 'MISTRAL_API_KEY',
            upstreamUrl: 'https://api.mistral.ai',
            keyHeader: BEARER,
            checkUrl: 'https://api.mistral.ai/v1/models',
            // Vibe takes its providers from VIBE_PROVIDERS, which replaces the default Mistral endpoint with the proxy.
            environment: proxyUrl => ({
                MISTRAL_API_KEY: PLACEHOLDER_KEY,
                VIBE_PROVIDERS: JSON.stringify([{ name: 'mistral', api_base: `${proxyUrl}/v1`, api_key_env_var: 'MISTRAL_API_KEY' }]),
            }),
        },
    },
    {
        id: 'qwen',
        label: 'Qwen',
        // Qwen Code starts in auto, where a model approves calls by itself.
        askModeId: 'default',
        runModeIds: { auto: 'auto', yolo: 'yolo' },
        midTurnMethod: 'drain',
        apiKey: {
            site: 'Alibaba Cloud Model Studio',
            secretName: 'DASHSCOPE_API_KEY',
            upstreamUrl: 'https://dashscope-intl.aliyuncs.com',
            keyHeader: BEARER,
            checkUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models',
            environment: proxyUrl => ({ OPENAI_API_KEY: PLACEHOLDER_KEY, OPENAI_BASE_URL: `${proxyUrl}/compatible-mode/v1` }),
        },
    },
    {
        id: 'kimi',
        label: 'Kimi',
        askModeId: 'default',
        // The names cross over in Kimi Code. Its yolo is Ask When Needed, which asks about risky actions. Its auto is Never Ask.
        runModeIds: { auto: 'yolo', yolo: 'auto' },
        signIn: { site: 'Kimi' },
        apiKey: {
            site: 'the Moonshot AI platform',
            secretName: 'MOONSHOT_API_KEY',
            upstreamUrl: 'https://api.moonshot.ai',
            keyHeader: BEARER,
            checkUrl: 'https://api.moonshot.ai/v1/models',
            // Kimi Code adds a model from these variables and picks it over a signed-in account.
            environment: proxyUrl => ({
                KIMI_MODEL_NAME: 'kimi-k3',
                KIMI_MODEL_PROVIDER_TYPE: 'kimi',
                KIMI_MODEL_API_KEY: PLACEHOLDER_KEY,
                KIMI_MODEL_BASE_URL: `${proxyUrl}/v1`,
            }),
        },
    },
    {
        id: 'opencode',
        label: 'OpenCode',
        answersCommandsEarly: true,
        signIn: { site: 'OpenCode', isFree: true },
        apiKey: {
            site: 'opencode.ai/auth',
            secretName: 'OPENCODE_API_KEY',
            upstreamUrl: 'https://opencode.ai',
            keyHeader: BEARER,
            checkUrl: 'https://opencode.ai/inference/v1/models',
            environment: proxyUrl => openCodeKeyEnvironment(proxyUrl, 'cloudbot-opencode-zen', '/inference/openai/v1'),
            variants: [
                {
                    method: 'apiKeyZen',
                    label: 'OpenCode Zen',
                    site: 'opencode.ai/auth',
                    checkUrl: 'https://opencode.ai/inference/v1/models',
                    action: 'acp-key-zen',
                    environment: proxyUrl => openCodeKeyEnvironment(proxyUrl, 'cloudbot-opencode-zen', '/inference/openai/v1'),
                },
                {
                    method: 'apiKeyGo',
                    label: 'OpenCode Go',
                    site: 'opencode.ai/auth',
                    checkUrl: 'https://opencode.ai/inference/go/v1/models',
                    action: 'acp-key-go',
                    environment: proxyUrl => openCodeKeyEnvironment(proxyUrl, 'cloudbot-opencode-go', '/inference/go/openai/v1'),
                },
            ],
        },
    },
];

const LOCAL_ACP_ARGS: Record<AcpProviderId, string[]> = {
    gemini: ['--acp'],
    copilot: ['--acp', '--stdio'],
    cursor: ['acp'],
    grok: ['--permission-mode', 'default', '--no-auto-update', 'agent', 'stdio'],
    mistral: [],
    qwen: ['--acp', '--auth-type', 'openai'],
    kimi: ['acp'],
    opencode: ['acp'],
};
const LOCAL_LOGIN_ARGS: Partial<Record<AcpProviderId, string[]>> = {
    copilot: ['login', '--device-code'],
    cursor: ['login'],
    grok: ['login', '--device-auth'],
    kimi: ['login'],
};

// Local mode runs a provider only when its CLI path is set, such as CLOUDBOT_GEMINI_PATH=/usr/local/bin/gemini.
function readLocalAcpPaths(environment: NodeJS.ProcessEnv): Partial<Record<AcpProviderId, string>> {
    const entries = ACP_PROVIDERS.map(spec => [spec.id, environment[`CLOUDBOT_${spec.id.toUpperCase()}_PATH`]] as const)
        .filter(([, path]) => path?.startsWith('/') === true);

    return Object.fromEntries(entries);
}

async function checkKeyAt(url: string, keyHeader: KeyHeader, key: string, badKeyStatus?: number): Promise<number> {
    const response = await fetch(url, { headers: { [keyHeader.name]: `${keyHeader.prefix}${key}` }, redirect: 'manual' });

    return response.status === badKeyStatus ? 401 : response.status;
}

// Asks the wrapper whether the provider keeps a sign-in. It ends with 0 when it does.
function readWrapperStatus(launch: { spawnFunction: SpawnFunction }, provider: AcpProviderId, accountSlug?: string): Promise<boolean | undefined> {
    const environment: Record<string, string> = {
        PATH: childPath(),
        ...(accountSlug === undefined ? {} : { CLOUDBOT_PROVIDER_ACCOUNT: accountSlug }),
    };
    const child = launch.spawnFunction(PROVIDER_AGENT_WRAPPER, [provider, 'status'], { stdio: 'ignore', env: environment });

    return new Promise((resolve) => {
        child.once('error', () => {
            resolve(undefined);
        });
        child.once('exit', (code) => {
            resolve(code === 0 || code === 1 ? code === 0 : undefined);
        });
    });
}

// A Gemini key runs on the Gemini CLI, which reports its own list, so only the subscription gets the agy list. When agy
// cannot list its models, the picker keeps the last list. When it is signed out, the list goes.
async function offerAgyModels(catalogs: ProviderModelCatalogs | undefined, provider: ProviderAccountId, method: ProviderMethod | undefined, isSignedIn: boolean, agyModels: CliModelList | undefined): Promise<void> {
    if (!isSignedIn) {
        agyModels?.forget();
    }

    if (catalogs === undefined || method === 'apiKey') {
        return;
    }

    if (!isSignedIn) {
        if (catalogs.get(provider) !== undefined) {
            catalogs.clear(provider);
        }

        return;
    }

    const revision = catalogs.revision(provider);
    const catalog = await agyModels?.read();

    if (catalog !== undefined) {
        catalogs.setIfRevision(provider, catalog, revision);
    }
}

// Headless agy does not say which commands it has, so the Docker wrapper asks its ACP server, see docker/agy-commands.js.
async function offerAgyCommands(catalogs: ProviderModelCatalogs | undefined, provider: ProviderAccountId, readCommands: (() => Promise<CliCommand[]>) | undefined): Promise<void> {
    if (catalogs === undefined || readCommands === undefined) {
        return;
    }

    const revision = catalogs.revision(provider);
    const commands = await readCommands();

    catalogs.setCommands(provider, commands, revision);
}

// Runs a turn with the sign-in or the key, whichever way the owner connected the provider last.
function methodRunner(
    signInRunner: AgentRunner | undefined,
    keyRunner: AgentRunner | undefined,
    method: () => Promise<ProviderMethod | undefined>,
    keyRunners: Partial<Record<ProviderMethod, AgentRunner>> = {},
): AgentRunner {
    const chosenRunner = async (): Promise<AgentRunner | undefined> => {
        const chosen = await method();

        return chosen === 'apiKey'
            ? keyRunner ?? signInRunner
            : chosen === 'apiKeyZen' || chosen === 'apiKeyGo'
                ? keyRunners[chosen] ?? keyRunner ?? signInRunner
                : signInRunner ?? keyRunner;
    };

    return {
        async* runTurn(request: TurnRequest): AsyncGenerator<AgentEvent> {
            const runner = await chosenRunner();

            if (runner !== undefined) {
                yield* runner.runTurn(request);
            }
        },
        // Only the Codex engines compact. A runner without compaction makes this a no-op.
        async compactSession(request: TurnRequest): Promise<void> {
            const runner = await chosenRunner();

            await runner?.compactSession?.(request);
        },
        async loadCommands(): Promise<void> {
            const runner = await chosenRunner();

            await runner?.loadCommands?.();
        },
    };
}

// Builds the engines, sign-ins and API keys of the providers that run over the Agent Client Protocol.
async function createAcpProviders(options: AcpProvidersOptions): Promise<AcpProviders> {
    const isAgentMode = options.agentUser !== undefined;
    const usable = ACP_PROVIDERS.filter(spec => isAgentMode || options.localPaths[spec.id] !== undefined);
    const proxies: KeyProxy[] = [];
    const forget = new Map<ProviderId, () => void>();
    const engines: Partial<Record<ProviderId, ProviderEngine>> = {};
    const signIns: ProviderSignIn[] = [];
    const apiKeys: ProviderApiKey[] = [];
    const launch = options.agentUser === undefined ? undefined : wrapperAgentLaunch(options.agentUser, PROVIDER_AGENT_WRAPPER);
    const signalLocal = launch?.signalProcess ?? ((child, action): void => {
        signalProcessTree(child, action, undefined);
    });

    async function buildForAccount(
        spec: AcpProviderSpec,
        accountId: ProviderAccountId,
        accountSlug: string | undefined,
        displayLabel: string,
        agyModelsForAccount: CliModelList | undefined,
        readAgyCommandsForAccount: (() => Promise<CliCommand[]>) | undefined,
    ): Promise<AcpAccountRuntime> {
        const localPath = options.localPaths[spec.id] ?? PROVIDER_AGENT_WRAPPER;
        const command = launch === undefined ? localPath : PROVIDER_AGENT_WRAPPER;
        const args = launch === undefined ? LOCAL_ACP_ARGS[spec.id] : [spec.id, 'acp'];
        const home = acpAccountHomeDir(options.dataDir, spec.id, accountSlug);
        const accountEnv: Record<string, string> = accountSlug === undefined ? {} : { CLOUDBOT_PROVIDER_ACCOUNT: accountSlug };
        // The Gemini subscription runs on agy, which has no ACP mode. It needs the Docker wrapper, so local mode has none.
        const agyEngine = spec.signIn?.usesAgy === true && launch !== undefined
            ? new AgyEngine({
                    label: displayLabel,
                    command: PROVIDER_AGENT_WRAPPER,
                    args: [spec.id, 'agy'],
                    launch,
                    loopback: options.loopback,
                    environment: accountEnv,
                    models: agyModelsForAccount,
                    loadCommands: () => offerAgyCommands(options.modelCatalogs, accountId, readAgyCommandsForAccount),
                })
            : undefined;
        const signInEngine = spec.signIn === undefined || spec.signIn.usesAgy === true
            ? undefined
            : new AcpEngine({
                    label: displayLabel,
                    command,
                    args,
                    homeFor: () => home,
                    loopback: options.loopback,
                    launch,
                    provider: accountId,
                    modelCatalogs: options.modelCatalogs,
                    authMethodId: spec.signIn.authMethodId,
                    headlessAuth: spec.signIn.headlessAuth,
                    environment: accountEnv,
                    askModeId: spec.askModeId,
                    runModeIds: spec.runModeIds,
                    midTurnMethod: spec.midTurnMethod,
                    workModeId: spec.workModeId,
                    answersCommandsEarly: spec.answersCommandsEarly,
                });
        const keySpec = spec.apiKey;
        const secretName = keySpec === undefined ? undefined : accountApiKeySecretName(keySpec.secretName, accountId);
        const proxy = keySpec !== undefined && secretName !== undefined
            ? await startKeyProxy({ vault: options.vault, secretName, upstreamUrl: keySpec.upstreamUrl, keyHeader: keySpec.keyHeader })
            : undefined;
        const keyVariantSpecs = keySpec === undefined
            ? []
            : keySpec.variants ?? [{ method: 'apiKey' as const, label: displayLabel, site: keySpec.site, checkUrl: keySpec.checkUrl, environment: keySpec.environment }];
        const keyRunnerEntries = proxy === undefined || keySpec === undefined
            ? []
            : keyVariantSpecs.map((variant) => {
                    // A variant can run through its own action of the Docker wrapper. Local mode uses the same command.
                    const variantArgs = launch !== undefined && variant.action !== undefined ? [spec.id, variant.action] : args;
                    const engine = new AcpEngine({
                        label: displayLabel,
                        command,
                        args: variantArgs,
                        homeFor: () => home,
                        loopback: options.loopback,
                        launch,
                        provider: accountId,
                        modelCatalogs: options.modelCatalogs,
                        authMethodId: keySpec.authMethodId,
                        headlessAuth: keySpec.headlessAuth,
                        environment: { ...accountEnv, ...variant.environment(proxy.url) },
                        askModeId: spec.askModeId,
                        runModeIds: spec.runModeIds,
                        midTurnMethod: spec.midTurnMethod,
                        workModeId: spec.workModeId,
                        answersCommandsEarly: spec.answersCommandsEarly,
                    });

                    return [variant.method, engine] as const;
                });
        const keyRunner = keyRunnerEntries[0]?.[1];
        const keyRunners: Partial<Record<ProviderMethod, AgentRunner>> = Object.fromEntries(keyRunnerEntries);

        let checkedAt = 0;
        let cachedStatus: boolean | undefined;
        let inFlightCheck: Promise<boolean | undefined> | undefined;
        let generation = 0;
        const forgetAccount = (): void => {
            generation += 1;
            checkedAt = 0;
            cachedStatus = undefined;
            inFlightCheck = undefined;
        };

        const runStatusCheck = async (started: number): Promise<boolean | undefined> => {
            if (spec.signIn?.usesAgy === true) {
                const isAgySignedIn = launch === undefined ? false : await readWrapperStatus(launch, spec.id, accountSlug);
                const method = await options.methodFor(accountId);

                if (started === generation && isAgySignedIn !== undefined) {
                    cachedStatus = isAgySignedIn;
                    checkedAt = Date.now();
                    // Model catalog refresh runs in the background so opening the menu never blocks on agy models.
                    void offerAgyModels(options.modelCatalogs, accountId, method, isAgySignedIn, agyModelsForAccount)
                        .catch(() => undefined);
                }

                return isAgySignedIn;
            }

            if (signInEngine === undefined) {
                return false;
            }

            // The agent user cannot enter the data folder, so its check runs in /tmp, which holds nothing of the bots.
            const checkFolder = launch === undefined ? home : '/tmp';
            const modelRevision = options.modelCatalogs?.revision(accountId);
            const status = await signInEngine.isSignedIn('setup', checkFolder, modelRevision);

            if (started === generation && status !== undefined) {
                cachedStatus = status;
                checkedAt = Date.now();
            }

            return status;
        };

        const isSignedIn = (): Promise<boolean | undefined> => {
            if (cachedStatus !== undefined && Date.now() - checkedAt < STATUS_CACHE_MS) {
                return Promise.resolve(cachedStatus);
            }

            if (inFlightCheck !== undefined) {
                return inFlightCheck;
            }

            const started = generation;
            const running = runStatusCheck(started)
                .finally(() => {
                    if (inFlightCheck === running) {
                        inFlightCheck = undefined;
                    }
                });

            inFlightCheck = running;

            return running;
        };

        const checkFreshSignIn = (): Promise<boolean | undefined> => {
            forgetAccount();

            return isSignedIn();
        };

        let signIn: ProviderSignIn | undefined;

        if (spec.signIn !== undefined) {
            const signInSpec = spec.signIn;
            const loginArgs = launch === undefined ? LOCAL_LOGIN_ARGS[spec.id] : [spec.id, 'login'];
            const login: ProviderSignIn = signInSpec.isFree === true || loginArgs === undefined
                ? {
                        id: accountId,
                        label: displayLabel,
                        site: signInSpec.site,
                        optionLabel: signInSpec.optionLabel,
                        isFree: true,
                        isSignedIn,
                        // A free provider has nothing to sign in to, so its sign-in ends at once.
                        start: () => {
                            forgetAccount();

                            return { link: Promise.resolve(null), finished: Promise.resolve({ ok: true }), cancel: () => undefined };
                        },
                    }
                : createCliSignIn({
                        id: accountId,
                        label: displayLabel,
                        site: signInSpec.site,
                        optionLabel: signInSpec.optionLabel,
                        needsCode: signInSpec.needsCode,
                        command,
                        args: loginArgs,
                        environment: { PATH: childPath(), HOME: home, ...accountEnv },
                        isSignedIn: checkFreshSignIn,
                        spawnFunction: launch?.spawnFunction,
                        signalProcess: signalLocal,
                    });

            const signOut = async (): Promise<void> => {
                if (spec.id === 'copilot' || spec.id === 'kimi' || spec.id === 'mistral') {
                    if (signInEngine === undefined) {
                        throw new Error('Missing ACP engine.');
                    }

                    await signInEngine.signOut();
                } else {
                    await runCliLogout(spec.id, command, home, launch, undefined, accountSlug);
                }

                forgetAccount();
                // A successful logout stands when the follow-up check cannot open a session.
                if (await isSignedIn() === true) {
                    throw new Error('The CLI still reports a sign-in.');
                }
            };

            const startLogin = (): ReturnType<ProviderSignIn['start']> => {
                forgetAccount();

                return login.start();
            };

            signIn = { ...login, start: startLogin, isSignedIn, signOut };
        }

        let apiKey: ProviderApiKey | undefined;

        if (keySpec !== undefined && secretName !== undefined && keyRunner !== undefined) {
            apiKey = {
                id: accountId,
                label: displayLabel,
                site: keySpec.site,
                secretName,
                checkKey: key => checkKeyAt(keySpec.checkUrl, keySpec.keyHeader, key, keySpec.badKeyStatus),
                ...(keySpec.variants === undefined
                    ? {}
                    : {
                            variants: keySpec.variants.map((variant): ProviderApiKeyVariant => ({
                                method: variant.method,
                                label: variant.label,
                                site: variant.site,
                                checkKey: key => checkKeyAt(variant.checkUrl, keySpec.keyHeader, key, keySpec.badKeyStatus),
                            })),
                        }),
            };
        }

        const runner = methodRunner(agyEngine ?? signInEngine, keyRunner, () => options.methodFor(accountId), keyRunners);
        const engine: ProviderEngine = {
            runner,
            loadCommands: async () => {
                await runner.loadCommands?.();
            },
            isConnected: async () => {
                if (options.isDisconnected?.(accountId) === true) {
                    return false;
                }

                const method = await options.methodFor(accountId);

                if ((method === 'apiKey' || method === 'apiKeyZen' || method === 'apiKeyGo') && secretName !== undefined) {
                    return options.vault.has(secretName);
                }

                return await isSignedIn() === true;
            },
        };

        return {
            id: accountId,
            provider: spec.id,
            engine,
            signIn,
            apiKey,
            forgetStatus: forgetAccount,
            close: async () => {
                await proxy?.close();
            },
        };
    }

    const built = usable.map(async (spec) => {
        const runtime = await buildForAccount(spec, spec.id, undefined, spec.label, options.agyModels, options.readAgyCommands);

        forget.set(spec.id, runtime.forgetStatus);
        engines[spec.id] = runtime.engine;
        if (runtime.signIn !== undefined) {
            signIns.push(runtime.signIn);
        }

        if (runtime.apiKey !== undefined) {
            apiKeys.push(runtime.apiKey);
        }

        proxies.push({ url: '', close: runtime.close });
    });

    await Promise.all(built);

    // The providers are built at the same time, so the lists are put back in the fixed order for the setup chat.
    const order = (id: string): number => ACP_PROVIDERS.findIndex(spec => spec.id === id);

    signIns.sort((first, second) => order(first.id) - order(second.id));
    apiKeys.sort((first, second) => order(first.id) - order(second.id));

    return {
        engines,
        signIns,
        apiKeys,
        forgetStatus: provider => forget.get(provider)?.(),
        available: usable.map(spec => spec.id),
        createAccount: async (account) => {
            const parsed = parseProviderAccountId(account.accountId);

            if (parsed === undefined || parsed.isPrimary || parsed.accountSlug === undefined) {
                return undefined;
            }

            const spec = usable.find(candidate => candidate.id === parsed.provider);

            if (spec === undefined) {
                return undefined;
            }

            const displayLabel = formatProviderAccountLabel(spec.id, account.accountLabel ?? parsed.accountSlug);

            return buildForAccount(spec, account.accountId, parsed.accountSlug, displayLabel, account.agyModels, account.readAgyCommands);
        },
        close: async () => {
            const closing = proxies.map(proxy => proxy.close());

            await Promise.all(closing);
        },
    };
}

export { ACP_PROVIDERS, BEARER, LOCAL_ACP_ARGS, PLACEHOLDER_KEY, checkKeyAt, createAcpProviders, methodRunner, offerAgyModels, openCodeKeyEnvironment, readLocalAcpPaths };
export type { AcpAccountBuildOptions, AcpAccountRuntime, AcpProviderId, AcpProviderSpec, AcpProviders };
