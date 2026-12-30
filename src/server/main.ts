import type { Server } from 'node:http';
import type { ChatEvent } from '../shared/chatTypes.ts';
import { chmodSync, mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { serve } from '@hono/node-server';
import { filterOwnerEnvironment, localClaudeConfigDir, validateAgentIsolation } from './agent/buildClaudeCommand.ts';
import { readServerConfig } from './config.ts';
import { inheritedEnvironment } from './childEnvironment.ts';

import { CLEANUP_INTERVAL_MS } from './attachments/cleanUploads.ts';
import { ClaudeCliEngine } from './agent/ClaudeCliEngine.ts';
import { CodexEngine } from './agent/CodexEngine.ts';
import { join } from 'node:path';
import { ProviderChoices } from './providers/ProviderChoices.ts';
import { ProviderAccountManager } from './providers/ProviderAccountManager.ts';
import { baseProviderOf, isPrimaryProviderAccount } from './providers/providerAccounts.ts';
import type { ProviderAccountId } from './providers/providerAccounts.ts';
import type { ProviderToolDependencies } from './providers/createProviderTools.ts';
import { ProviderCommands } from './providers/ProviderCommands.ts';
import { ProviderRunner } from './providers/ProviderRunner.ts';
import { CliModelList } from './providers/CliModelList.ts';
import { ProviderModelCatalogs } from './providers/ProviderModelCatalogs.ts';
import { readAgyModelCatalog } from './agent/readAgyModelCatalog.ts';
import { getClaudeModelCatalog } from './claudeAuth/getClaudeModelCatalog.ts';
import type { ProviderEngine } from './providers/ProviderRunner.ts';
import { createChatgptSignIn } from './providers/chatgptSignIn.ts';
import { BEARER, PLACEHOLDER_KEY, checkKeyAt, createAcpProviders, methodRunner } from './providers/acpProviders.ts';
import type { ProviderMethod } from './setup/SetupConversation.ts';
import type { ProviderId } from './providers/providerIds.ts';
import { PROFILE_SERVER_NAME } from './agent/createProfileToolServer.ts';
import { AGENT_TURN_ROOT, startLoopbackToolServer } from './agent/createLoopbackToolServer.ts';
import { SetupAccess } from './access/SetupAccess.ts';
import { HubClient } from './people/HubClient.ts';
import { PasskeyService } from './access/PasskeyService.ts';
import { buildSetupLink } from './access/setupLinkUrl.ts';
import { WorkSettings } from './providers/WorkSettings.ts';
import { ConnectedProviders } from './providers/ConnectedProviders.ts';
import { ProviderUsage, parseAgyUsage, parseClaudeUsage, parseClaudeUsageData, parseCodexRateLimits, parseCopilotUsage, parseKimiUsage } from './providers/ProviderUsage.ts';
import { readAgyCommands } from './providers/cliCommands.ts';
import { getProviderUsageBody, runProviderAction } from './providers/getProviderUsageBody.ts';
import type { ProviderUsageWindow } from '../shared/providerTypes.ts';
import { getClaudeUsageData, getClaudeUsageText } from './claudeAuth/getClaudeUsage.ts';
import { getCodexUsage } from './codexAuth/getCodexUsage.ts';
import { createToolCallReviewer } from './approvals/createToolCallReviewer.ts';
import { ChatService } from './chat/ChatService.ts';
import { describeRuleChange } from './rules/describeRuleChange.ts';
import { describeLimitChange } from './limits/createLimitTools.ts';
import { createApp } from './createApp.ts';
import { ScreenHolder } from './desktop/ScreenHolder.ts';
import { DEFAULT_VNC_PORT, attachVncProxy } from './desktop/attachVncProxy.ts';
import { DESKTOP_DEVTOOLS_URL } from './desktop/BrowserControl.ts';
import { DESKTOP_INPUT_PATH, DesktopInput } from './desktop/DesktopInput.ts';
import { MobileSites } from './desktop/MobileSites.ts';
import { attachScreencast } from './desktop/attachScreencast.ts';
import { buildLocalBrowserCommand, buildLocalBrowserTools, createLocalBrowserSpawn, defaultLocalBrowserEnvironment, localBrowserProfileDir, localGatePortFor, planLocalBrowser, saveLocalGatePort, startPlannedGate, verifyLocalBrowserGate } from './desktop/localBrowser.ts';
import { BrowserGate } from './desktop/BrowserGate.ts';
import { DesktopSupervisor, buildDesktopCommand } from './desktop/DesktopSupervisor.ts';
import { OnDemandDesktop, isDesktopReady } from './desktop/OnDemandDesktop.ts';
import type { DesktopHold } from './desktop/OnDemandDesktop.ts';
import { createAiMemoryService } from './memory/AiMemoryService.ts';
import { AiMemoryBackupService } from './memory/AiMemoryBackupService.ts';
import { AiMemoryMaintenanceService } from './memory/AiMemoryMaintenanceService.ts';
import { AiMemoryProfileClient } from './memory/AiMemoryProfileClient.ts';
import { GoogleDriveBackupClient } from './memory/GoogleDriveBackupClient.ts';
import { MemorySettings } from './memory/MemorySettings.ts';
import { BotStore } from './store/BotStore.ts';
import { ChannelStore } from './store/ChannelStore.ts';
import { BrowserAllowStore } from './store/BrowserAllowStore.ts';
import { MessageStore } from './store/MessageStore.ts';
import { RoutineScheduler } from './routines/RoutineScheduler.ts';
import { RoutineStore } from './store/RoutineStore.ts';
import { TaskStore } from './store/TaskStore.ts';
import { IntegrationStore } from './store/IntegrationStore.ts';
import { IntegrationService } from './integrations/IntegrationService.ts';
import { AGENT_WORKSPACE_ROOT, agentWorkspacePath } from './agent/prepareAgentWorkspace.ts';
import { asIntegrationUser, runCleanup, runIntegrationProcess } from './integrations/runIntegrationProcess.ts';
import { RuleStore } from './store/RuleStore.ts';
import { SkillStore } from './store/SkillStore.ts';
import { describeSkillChange } from './skills/describeSkillChange.ts';
import { LimitStore } from './store/LimitStore.ts';
import { ModelStore } from './store/ModelStore.ts';
import { WebhookStore } from './store/WebhookStore.ts';
import { DeliveryMemory, WebhookRefusalLog } from './webhooks/webhookMemory.ts';
import { WatchStore } from './store/WatchStore.ts';
import { AppTriggerStore } from './store/AppTriggerStore.ts';
import { AppTriggerScheduler } from './triggers/AppTriggerScheduler.ts';
import { createSourceDeps } from './triggers/createSourceDeps.ts';
import { WhatsAppSetup } from './whatsapp/WhatsAppSetup.ts';
import { WhatsAppStore } from './store/WhatsAppStore.ts';
import { WatchScheduler } from './watches/WatchScheduler.ts';
import { fetchWatchedPage } from './watches/fetchWatchedPage.ts';
import { ensureDefaultBot } from './store/ensureDefaultBot.ts';
import { ActionLog } from './logs/ActionLog.ts';
import { openDatabase } from './store/openDatabase.ts';
import { databasePath } from './store/resolveDataDir.ts';
import { PasskeyStore } from './store/PasskeyStore.ts';
import { ProviderAccountStore } from './store/ProviderAccountStore.ts';
import { SettingsStore } from './store/SettingsStore.ts';
import { checkApiKey } from './setup/checkApiKey.ts';
import { SetupConversation, API_KEY_NAME } from './setup/SetupConversation.ts';
import { startClaudeLogin } from './claudeAuth/startClaudeLogin.ts';
import { getClaudeAuthStatus } from './claudeAuth/getClaudeAuthStatus.ts';
import { signOutClaude } from './claudeAuth/signOutClaude.ts';
import { BotSecrets } from './secrets/BotSecrets.ts';
import { Vault } from './vault/Vault.ts';
import { startKeyProxy } from './vault/KeyProxy.ts';
import type { KeyProxy } from './vault/KeyProxy.ts';
import { AppProxy } from './apps/AppProxy.ts';
import { AppOAuth } from './apps/AppOAuth.ts';
import { AppOAuthTokens } from './apps/AppOAuthTokens.ts';
import { readGoogleHubRoute } from './apps/googleEndpoints.ts';
import { createVoiceTranscriber } from './voice/transcribeAudio.ts';
import { VoiceCallConfig } from './voice/VoiceCallConfig.ts';
import { VoiceCallBotBridge } from './voice/VoiceCallBotBridge.ts';
import { attachVoiceLiveProxy } from './voice/attachVoiceLiveProxy.ts';
import { MeetingRecorder } from './meetings/MeetingRecorder.ts';
import { saveFiles } from './attachments/saveUpload.ts';
import { BitwardenAccountStore } from './bitwarden/bitwardenAccount.ts';
import { BitwardenVault } from './bitwarden/BitwardenVault.ts';
import { ConnectedApps } from './apps/ConnectedApps.ts';
import { createGuardedFetch } from './apps/guardedFetch.ts';
import { GithubProxy } from './github/GithubProxy.ts';
import { createLoopbackCertificate, removeLoopbackCertificate } from './github/loopbackCertificate.ts';
import { GITHUB_SITE, GITHUB_TOKEN_NAME, readGithubToken } from './github/githubRouting.ts';
import { TemplateGallery, readGalleryRepo } from './bots/templateGallery.ts';
import { createDefaultGalleryTransport } from './bots/galleryTransport.ts';
import { checkAppUrl, defaultAppAddressDeps } from './apps/appAddress.ts';
import type { AllowedPrivateHost } from './apps/appAddress.ts';
import { ConnectedAppStore } from './store/ConnectedAppStore.ts';
import { PushSubscriptionStore } from './store/PushSubscriptionStore.ts';
import { createPushSender } from './push/createPushSender.ts';
import { loadOrCreateVapidKeys } from './push/loadVapidKeys.ts';
import { PushNotifier } from './push/PushNotifier.ts';
import { TELEGRAM_API_ORIGIN, createTelegramApi } from './telegram/TelegramApi.ts';
import { TelegramBridge } from './telegram/TelegramBridge.ts';
import { TELEGRAM_TOKEN_SECRET_NAME } from './telegram/createTelegramTools.ts';
import { DISCORD_API_ORIGIN, createDiscordApi } from './discord/DiscordApi.ts';
import { DiscordBridge } from './discord/DiscordBridge.ts';
import { DISCORD_TOKEN_SECRET_NAME } from './discord/createDiscordTools.ts';
import { EmailAccountStore } from './store/EmailAccountStore.ts';
import { EmailAccountService } from './email/EmailAccountService.ts';
import { EmailPasswordStore } from './email/EmailPasswordStore.ts';
import { ImapEmailReader } from './email/ImapEmailReader.ts';
import { EmailPoller } from './email/EmailPoller.ts';
import { SmtpEmailSender } from './email/SmtpEmailSender.ts';

interface RuntimeConnection {
    proxy?: KeyProxy;
}

// The server reads its environment once here. The modules below take the values as options.
const config = readServerConfig(process.env);

validateAgentIsolation(config.agentUser, config.nodeEnv);

const { port, host, version, dataDir, hubConfig } = config;
const databaseFilePath = databasePath(dataDir);
// One database handle serves the setup access and the chat stores.
const opened = await openDatabase(databaseFilePath);

function createPasskeyService(): PasskeyService | undefined {
    try {
        return new PasskeyService({ store: new PasskeyStore(opened.db), access, publicUrl: config.publicBaseUrl });
    } catch {
        console.error('Passkeys are off: CLOUDBOT_PUBLIC_URL is not a full address such as https://bot.example.com.');

        return undefined;
    }
}

const settings = new SettingsStore(opened.db);
const access = new SetupAccess(settings);
// Passkeys are bound to the host name the owner opens, the same address the setup link uses. A public address that is
// not a URL leaves passkeys off, and the setup link still works.
const passkeys = hubConfig === undefined ? createPasskeyService() : undefined;
const botStore = new BotStore(opened.db);
const channelStore = new ChannelStore(opened.db);
const messageStore = new MessageStore(opened.db);

await ensureDefaultBot(botStore);

const { claudePath, agentUser } = config;

// Without an agent user the bot runs as the owner's own account, so the owner should know it at start.
if (!agentUser) {
    console.warn('Local mode: the bot runs as you, on this computer. It can read your files and run commands with your account. Use Docker or CLOUDBOT_AGENT_USER to keep it apart.');
}

// Local mode keeps CloudBot's CLI login in its own folder under the data dir, never in the owner's ~/.claude.
// Docker already runs the CLI as the bot user, whose home is separate, so it keeps that location.
const claudeConfigDir = agentUser ? undefined : localClaudeConfigDir(dataDir);

if (claudeConfigDir !== undefined) {
    mkdirSync(claudeConfigDir, { recursive: true, mode: 0o700 });
    // The mode of mkdirSync applies only when the folder is created, so an existing folder is tightened here.
    chmodSync(claudeConfigDir, 0o700);
}

const authOptions = {
    claudePath: claudePath ?? 'claude',
    ...(agentUser ? { agentUser } : {}),
    ...(claudeConfigDir === undefined ? {} : { configDir: claudeConfigDir }),
};
const serverEnvironment = inheritedEnvironment();
const environment = filterOwnerEnvironment(serverEnvironment);

if (claudeConfigDir !== undefined) {
    environment.CLAUDE_CONFIG_DIR = claudeConfigDir;
}
const connection: RuntimeConnection = {};
// The CLI reaches the bot's tools and the approval hook through this loopback server. Docker keeps the turn folders under a
// root the bot user can read, see docker/Dockerfile. Local mode uses the temp folder.
const loopback = await startLoopbackToolServer(PROFILE_SERVER_NAME, {
    turnRoot: agentUser ? AGENT_TURN_ROOT : undefined,
    agentReadable: agentUser !== undefined,
});
const claudeRunner = new ClaudeCliEngine({ loopback, pathToClaudeCodeExecutable: claudePath, environment, agentUser, nodeEnv: config.nodeEnv });
// The Codex CLI runs bots on a ChatGPT subscription. The image sets CODEX_PATH. Without it, ChatGPT is not offered.
const codexPath = config.codexPath;
// Local mode keeps CloudBot's ChatGPT sign-in under the data dir, never in the owner's ~/.codex. Docker keeps it in the bot home.
const codexHome = join(dataDir, 'codex', 'home');
const codexAuthOptions = codexPath === undefined ? undefined : { codexPath, codexHome, ...(agentUser ? { agentUser } : {}) };
const chatgptSignIn = codexAuthOptions === undefined ? undefined : createChatgptSignIn(codexAuthOptions);
// Claude, ChatGPT and Gemini (agy) are read through their CLIs. Copilot and Kimi are read with the call their own CLI
// makes. All but Claude and ChatGPT need the Docker wrapper that holds the sign-in. Any other provider shows as not available.
const readClaudeWindows = async (): Promise<ProviderUsageWindow[]> => {
    const data = await getClaudeUsageData(authOptions)
        .catch(() => ({}));
    const windows = parseClaudeUsageData(data);

    if (windows.length > 0) {
        return windows;
    }

    // A CLI that does not know get_usage still has the text of its usage screen.
    const text = await getClaudeUsageText(authOptions);

    return parseClaudeUsage(text);
};
const readChatgptWindows = async (options: NonNullable<typeof codexAuthOptions>): Promise<ProviderUsageWindow[]> => {
    const limits = await getCodexUsage(options);

    return parseCodexRateLimits(limits);
};
const providerUsage = new ProviderUsage({
    claude: readClaudeWindows,
    ...(codexAuthOptions === undefined ? {} : { chatgpt: () => readChatgptWindows(codexAuthOptions) }),
    ...(agentUser === undefined
        ? {}
        : {
                copilot: async () => parseCopilotUsage(await getProviderUsageBody('copilot', { agentUser })),
                gemini: async () => parseAgyUsage(await getProviderUsageBody('gemini', { agentUser })),
                kimi: async () => parseKimiUsage(await getProviderUsageBody('kimi', { agentUser })),
            }),
}, {
    sourceFor: accountId => accountManager.usageSourceFor(accountId),
    labelFor: accountId => accountManager.labelFor(accountId),
    accountLabelFor: accountId => accountManager.accountLabelFor(accountId),
});
const providerChoices = new ProviderChoices(settings);
// The image sets CLOUDBOT_DESKTOP_COMMAND, and its desktop starts Chromium. Without it, local runs start an installed
// Chrome, Chromium or Edge with its own profile, and the browser tools stay off when none is found.
// The desktop starts only when a tool or a screen view holds it, and stops after an idle period. See OnDemandDesktop.
const desktopCommand = buildDesktopCommand(config.desktopCommand, agentUser);
const desktop = desktopCommand === undefined
    ? undefined
    : new OnDemandDesktop({
            supervisor: new DesktopSupervisor({ desktopCommand }),
            isReady: () => isDesktopReady({ devtoolsUrl: DESKTOP_DEVTOOLS_URL, vncPort: DEFAULT_VNC_PORT }),
            isTurnRunning: () => chatService.hasRunningTurn(),
        });
const holdDesktop: DesktopHold | undefined = desktop === undefined ? undefined : () => desktop.hold();
// The bots' long-term memory runs beside the server. Without the switch or the binary there is no service, and turns stay as they were.
const memorySettings = new MemorySettings(settings);
const isGroupInstance = hubConfig?.role === 'group';
const initialRetentionDays = await memorySettings.getObservationRetentionDays();
const aiMemory = createAiMemoryService({
    isEnabled: config.aiMemoryEnabled,
    dataDir,
    isGroup: isGroupInstance,
    observationRetentionDays: initialRetentionDays,
});
// The bot sees and drives the whole desktop through a fixed helper that runs as the agent user, like the desktop itself.
const desktopInputCommand = desktop === undefined ? undefined : buildDesktopCommand(DESKTOP_INPUT_PATH, agentUser);
const desktopInput = desktopInputCommand === undefined ? undefined : new DesktopInput(desktopInputCommand, undefined, holdDesktop);
const localBrowserEnvironment = defaultLocalBrowserEnvironment();
const localProfileDir = localBrowserProfileDir(dataDir);
// The plan decides the desktop, no browser, a new local browser or a reused one. It logs why a browser stays off.
const localPlan = await planLocalBrowser({
    hasDesktop: desktop !== undefined,
    hasAgentUser: agentUser !== undefined,
    environment: localBrowserEnvironment,
    profileDir: localProfileDir,
});
const localTools = buildLocalBrowserTools(localPlan, localProfileDir, holdDesktop);
const browser = localTools.browser;
// Why the setup chat says the bot has no browser. With an agent user nothing is said, since the log says why.
const noBrowserReason = localTools.noBrowserReason;
const screen = new ScreenHolder();
const vault = new Vault(dataDir);
const botSecrets = new BotSecrets(vault);
const emailAccountStore = new EmailAccountStore(opened.db);
const emailPasswordStore = new EmailPasswordStore(vault);
const emailAccountService = new EmailAccountService(emailAccountStore, emailPasswordStore);
const emailSender = new SmtpEmailSender(emailAccountService);
const ruleStore = new RuleStore(opened.db);
const skillStore = new SkillStore(opened.db);
const routineStore = new RoutineStore(opened.db);
const taskStore = new TaskStore(opened.db);
const modelStore = new ModelStore(opened.db);
const providerModelCatalogs = new ProviderModelCatalogs();
// The CLIs list their own models, so a new model needs no change here.
const claudeModels = new CliModelList(() => getClaudeModelCatalog(authOptions));
const agyModels = agentUser === undefined
    ? undefined
    : new CliModelList(async () => {
            const output = await runProviderAction('gemini', 'models', { agentUser });

            return readAgyModelCatalog(output);
        });

// The menu offers the plain Claude aliases until the CLI has answered, so nothing waits for this.
async function offerClaudeModels(): Promise<void> {
    const revision = providerModelCatalogs.revision('claude');
    const catalog = await claudeModels.read();

    if (catalog !== undefined) {
        providerModelCatalogs.setIfRevision('claude', catalog, revision);
        providerModelCatalogs.setCommands('claude', catalog.commands ?? [], revision);
    }
}
// The provider list is built below. It is read only when an owner saves a choice.
// One kept answer about the sign-ins for the pages, the turns and the tools, since asking each CLI can take a moment.
const connectedProviders = new ConnectedProviders(onChecked => setup.connectedProviders(onChecked), () => setup.connectionVersion());
const workSettings = new WorkSettings({ settings, modelStore, modelCatalogs: providerModelCatalogs, providerFor: botId => providerChoices.forBot(botId), available: () => providerTools.available, connected: () => connectedProviders.read(), labelFor: accountId => accountManager.labelFor(accountId) });
const limitStore = new LimitStore(opened.db);
const webhookStore = new WebhookStore(opened.db);
// One log for the whole process, so the bot and the owner see the same refused calls. It is kept in memory only.
const webhookRefusals = new WebhookRefusalLog();
// The delivery ids, shared by the call route and the owner routes, so a deleted webhook drops its ids.
const webhookDeliveries = new DeliveryMemory();
const watchStore = new WatchStore(opened.db);
const triggerStore = new AppTriggerStore(opened.db);
const browserAllowStore = new BrowserAllowStore(opened.db);
const connectedAppStore = new ConnectedAppStore(opened.db);

// The hosts the owner allowed the browser to reach. Only those may be private for a connected app.
async function allowedPrivateHosts(): Promise<AllowedPrivateHost[]> {
    const records = await browserAllowStore.list();

    return records.map(record => ({ host: record.host, port: record.port }));
}
// The proxy holds the tokens of the connected servers. The bot reaches them only through it, and each request is checked again.
const appProxy = new AppProxy({
    checkUpstream: async (url) => {
        const hosts = await allowedPrivateHosts();
        const addressDeps = defaultAppAddressDeps(hosts);
        const checked = await checkAppUrl(url.href, addressDeps);

        return checked.addresses;
    },
});

await appProxy.start();
const memoryGateAddress = aiMemory === undefined
    ? undefined
    : appProxy.register('__cloudbot_ai_memory__', {
            upstream: new URL(`${aiMemory.serverBaseUrl()}/mcp`),
            readToken: () => aiMemory.readToken(),
            allowLoopback: true,
        });
// The sign-in of a server with its own page: the owner approves there, and the token goes to the vault, never to the page or the bot.
const appOAuthFetch = createGuardedFetch(allowedPrivateHosts);
const appOAuthTokens = new AppOAuthTokens({ secrets: botSecrets, fetchFunction: appOAuthFetch });
const connectedApps = new ConnectedApps({ store: connectedAppStore, secrets: botSecrets, proxy: appProxy, allowedHosts: allowedPrivateHosts, oauthTokens: appOAuthTokens });
// The Google client comes from the install .env, never from the bot. On a hub, Google sends the owner back to the apex.
const googleClient = config.googleClient;
const googleHub = hubConfig === undefined ? undefined : readGoogleHubRoute(config.publicUrl, hubConfig.personName);
// The Bitwarden CLI runs only in this process. Its state lives in a folder inside the data folder, which the bot cannot open.
const bitwardenVault = new BitwardenVault({ accounts: new BitwardenAccountStore(botSecrets), baseDir: join(dataDir, 'bitwarden') });
// The GitHub card signs in with the OAuth app of the server. A bot deleted while its owner was on GitHub gets no token.
const githubSignIn = config.githubClient === undefined
    ? undefined
    : {
            client: config.githubClient,
            saveToken: async (botId: string, token: string): Promise<boolean> => {
                const bot = await botStore.getById(botId);

                if (bot === undefined) {
                    return false;
                }

                botSecrets.save(botId, GITHUB_TOKEN_NAME, GITHUB_SITE, token);

                return true;
            },
        };
const appOAuth = new AppOAuth({ connectedApps, tokens: appOAuthTokens, fetchFunction: appOAuthFetch, googleClient: googleClient === undefined ? undefined : { clientId: googleClient.clientId, clientSecret: googleClient.clientSecret }, github: githubSignIn, googleHub });

// The gate is the browser's only way out. It starts before the browser, so Chromium never runs without it.
function createBrowserGate(gatePort: number | undefined): BrowserGate {
    return new BrowserGate({
        ...(gatePort === undefined ? {} : { port: gatePort }),
        isAllowed: (host, allowedPort) => browserAllowStore.isAllowed(host, allowedPort),
    });
}

const localGatePort = localGatePortFor(localPlan);
const browserGate = browser === undefined
    ? undefined
    : await startPlannedGate(createBrowserGate, localGatePort, localPlan.kind);

// A reused browser whose gate port is taken has no gate, so its tools stay off, and the setup chat says it is left open.
const isReusedGateBusy = browser !== undefined && browserGate === undefined;

if (browser !== undefined && isReusedGateBusy) {
    browser.disable('The browser tools are off, because the gate port of the browser left open from the last run is taken.');
}

// Integrations run as their own user, which cannot read the vault, the workspaces or the bot's shell. They need the
// agent user too, so their workspace path is the one the chat uses. Otherwise they stay off.
function readIntegrationUser(agentUserName: string | undefined, integrationUserName: string | undefined): string | undefined {
    if (integrationUserName === undefined) {
        console.log('Integrations stay off: CLOUDBOT_INTEGRATION_USER is not set.');

        return undefined;
    }

    if (agentUserName === undefined) {
        console.log('Integrations stay off: CLOUDBOT_AGENT_USER is not set, so the workspace path would not match the chat.');

        return undefined;
    }

    return integrationUserName;
}

const integrationUser = readIntegrationUser(agentUser, config.integrationUser);
const integrationService = integrationUser === undefined
    ? undefined
    : new IntegrationService({
            store: new IntegrationStore(opened.db),
            secrets: botSecrets,
            workspaceFor: botId => agentWorkspacePath(botId, AGENT_WORKSPACE_ROOT),
            run: (request) => {
                const wrapped = asIntegrationUser(integrationUser, request);

                return runIntegrationProcess(wrapped);
            },
            cleanup: () => runCleanup(integrationUser),
        });
const toolCallReviewer = createToolCallReviewer({
    // The card of an integration change shows its script, so the owner approves what runs. Set only with integrations.
    describeChange: integrationService === undefined ? undefined : (botId, mode, input) => integrationService.describeChange(botId, mode, input),
    // The rule card and the bot delete check read the stores and the chat service, which is defined below. The calls happen later, in a turn.
    describeRuleChange: (botId, input) => describeRuleChange(ruleStore, botId, input),
    describeSkillChange: (botId, change, input) => describeSkillChange(skillStore, botId, change, input),
    describeLimitChange: (botId, input) => describeLimitChange(limitStore, botId, input),
    describeBotDelete: botId => chatService.describeBotDelete(botId),
    describeBotImport: (botId, input) => chatService.describeBotImport(botId, input),
    describeGalleryInstall: (botId, input) => chatService.describeGalleryInstall(botId, input),
    describeGalleryShare: botId => chatService.describeGalleryShare(botId),
});
// The bot's git and gh reach GitHub only through this proxy. It needs openssl for its loopback certificate, so without it GitHub routing is off.
const githubCertificate = await createLoopbackCertificate()
    .catch(() => {
        console.error('GitHub routing is off, because openssl could not make the loopback certificate.');

        return undefined;
    });
// The type is written out, since chatService is defined after this and TypeScript cannot infer the closures' types otherwise.
const githubProxy: GithubProxy | undefined = githubCertificate === undefined
    ? undefined
    : new GithubProxy({
            readToken: botId => readGithubToken(botSecrets, botId),
            // The review and any card run in the chat service. chatService is set below, before any turn can run.
            approve: (botId, summary, detail) => chatService.reviewGithubWrite(botId, summary, detail),
            key: githubCertificate.key,
            cert: githubCertificate.cert,
            caFile: githubCertificate.caFile,
            bundleFile: githubCertificate.bundleFile,
        });
// Push notifications. The key is made once in the data folder and never leaves the server. Only its public half goes to the browser.
const vapidKeys = loadOrCreateVapidKeys(dataDir);
const pushSubscriptionStore = new PushSubscriptionStore(opened.db);
const pushNotifier = new PushNotifier({
    store: pushSubscriptionStore,
    keys: vapidKeys,
    send: createPushSender(),
    subject: config.pushSubject,
});
// The public gallery of templates. CLOUDBOT_GALLERY_REPO points it at another repository, such as a fork.
const templateGallery = new TemplateGallery({ repo: readGalleryRepo(config.galleryRepo), transport: createDefaultGalleryTransport() });
// How long a ChatGPT sign-in check is trusted, so a turn does not start an extra app server each time.
const CHATGPT_STATUS_CACHE_MS = 5 * 60 * 1000;
let chatgptCheckedAt = 0;
// The way each provider account was connected last, a sign-in or an API key. A turn uses that way.
const methodFor = async (provider: ProviderAccountId): Promise<ProviderMethod | undefined> => {
    const saved = await settings.get(`provider.method.${provider}`);
    const method = saved === 'apiKey' || saved === 'apiKeyZen' || saved === 'apiKeyGo' || saved === 'signIn' ? saved : undefined;

    providerModelCatalogs.useMethod(provider, method);

    return method;
};
const acpProviders = await createAcpProviders({ agentUser, vault, loopback, methodFor, isDisconnected: provider => setup.isDisconnected(provider), dataDir, localPaths: config.localAcpPaths, modelCatalogs: providerModelCatalogs, agyModels, readAgyCommands: agentUser === undefined ? undefined : async () => readAgyCommands(await runProviderAction('gemini', 'commands', { agentUser })) });
const engines: Partial<Record<ProviderId, ProviderEngine>> = {
    ...acpProviders.engines,
    claude: {
        runner: claudeRunner,
        isConnected: () => {
            const isConnected = setup.isClaudeConnected();

            if (isConnected) {
                void offerClaudeModels();
            }

            return Promise.resolve(isConnected);
        },
        loadCommands: offerClaudeModels,
    },
};

// An OpenAI API key runs Codex in its own folder, signed in with a placeholder. The key proxy adds the real key.
const OPENAI_KEY_NAME = 'OPENAI_API_KEY';
const openaiKeyProxy = codexPath === undefined ? undefined : await startKeyProxy({ vault, secretName: OPENAI_KEY_NAME, upstreamUrl: 'https://api.openai.com', keyHeader: BEARER });

if (codexPath !== undefined && chatgptSignIn !== undefined && openaiKeyProxy !== undefined) {
    const signIn = chatgptSignIn;
    const agentOptions = agentUser ? { agentUser, imageRoot: AGENT_TURN_ROOT } : {};
    const subscriptionEngine = new CodexEngine({ codexPath, codexHomeFor: () => codexHome, loopback, callGates: appProxy, modelCatalogs: providerModelCatalogs, ...agentOptions });
    const keyEngine = new CodexEngine({
        codexPath,
        codexHomeFor: () => join(dataDir, 'codex', 'key-home'),
        loopback,
        callGates: appProxy,
        modelCatalogs: providerModelCatalogs,
        ...agentOptions,
        apiKeyLogin: PLACEHOLDER_KEY,
        extraConfig: [`openai_base_url="${openaiKeyProxy.url}/v1"`],
        // docker/cloudbot-codex keeps the key sign-in in its own folder, beside the ChatGPT one.
        ...(agentUser ? { environment: { CLOUDBOT_CODEX_KEY_MODE: '1' } } : {}),
    });

    const codexRunner = methodRunner(subscriptionEngine, keyEngine, () => methodFor('chatgpt'));

    engines.chatgpt = {
        runner: codexRunner,
        loadCommands: async () => {
            await codexRunner.loadCommands?.();
        },
        isConnected: async () => {
            if (setup.isDisconnected('chatgpt')) {
                return false;
            }

            const revision = providerModelCatalogs.revision('chatgpt');

            if (await methodFor('chatgpt') === 'apiKey') {
                return vault.has(OPENAI_KEY_NAME);
            }

            if (Date.now() - chatgptCheckedAt < CHATGPT_STATUS_CACHE_MS) {
                return true;
            }

            const isSignedIn = await signIn.isSignedIn() === true;

            if (providerModelCatalogs.revision('chatgpt') === revision) {
                chatgptCheckedAt = isSignedIn ? Date.now() : 0;
            }

            return isSignedIn;
        },
    };
}

const availableBaseProviders: ProviderId[] = ['claude', ...(chatgptSignIn === undefined ? [] : ['chatgpt' as const]), ...acpProviders.available];
const providerAccountStore = new ProviderAccountStore(opened.db);
const baseEnvironment = filterOwnerEnvironment(serverEnvironment);
const accountManager: ProviderAccountManager = new ProviderAccountManager({
    store: providerAccountStore,
    vault,
    dataDir,
    agentUser,
    nodeEnv: config.nodeEnv,
    claudePath,
    codexPath,
    baseEnvironment,
    loopback,
    appProxy,
    modelCatalogs: providerModelCatalogs,
    acpProviders,
    availableBaseProviders,
    methodFor,
    isDisconnected: accountId => setup.isDisconnected(accountId),
});

await accountManager.start();

const providerCommands = new ProviderCommands({
    engines,
    engineFor: accountId => accountManager.engineFor(accountId) ?? engines[accountId as ProviderId],
    modelCatalogs: providerModelCatalogs,
});
const providerRunner = new ProviderRunner({
    engines,
    engineFor: accountId => accountManager.engineFor(accountId) ?? engines[accountId as ProviderId],
    labelFor: accountId => accountManager.labelFor(accountId),
    closeAll: () => accountManager.close(),
    providerFor: botId => providerChoices.forBot(botId),
    providerChoiceFor: (botId, provider) => modelStore.getProviderChoice(botId, provider),
    modelCatalogs: providerModelCatalogs,
    noteDefaultModel: (provider, model) => workSettings.noteDefaultModel(provider, model),
});

// The token is used only for the Telegram API site the owner saved it for.
function readTelegramToken(botId: string): string | undefined {
    const secret = botSecrets.read(botId, TELEGRAM_TOKEN_SECRET_NAME);

    return secret?.site === TELEGRAM_API_ORIGIN ? secret.value : undefined;
}

// The bot chat both messenger bridges talk to. chatService is set below, before a turn can run.
const messengerChat = {
    sendMessage: (botId: string, text: string) => chatService.sendMessage(botId, text),
    subscribe: (botId: string, listener: (event: ChatEvent) => void) => chatService.subscribe(botId, listener),
    postNotice: async (botId: string, text: string): Promise<void> => {
        await chatService.postSetupMessage(botId, { kind: 'text', text });
    },
};

const telegramBridge = new TelegramBridge({
    chat: messengerChat,
    settings,
    readToken: readTelegramToken,
    createApi: token => createTelegramApi(token),
});

// The token is used only for the Discord site the owner saved it for.
function readDiscordToken(botId: string): string | undefined {
    const secret = botSecrets.read(botId, DISCORD_TOKEN_SECRET_NAME);

    return secret?.site === DISCORD_API_ORIGIN ? secret.value : undefined;
}

const discordBridge = new DiscordBridge({
    chat: messengerChat,
    settings,
    readToken: readDiscordToken,
    createApi: token => createDiscordApi(token),
});
// The number each bot receives from. The app secret, the verify token and the owner's number stay in the vault.
const whatsappStore = new WhatsAppStore(opened.db);
// Setup posts a secure form into the chat for each value it still needs. chatService is set below, before a turn can run.
const whatsappSetup = new WhatsAppSetup({
    store: whatsappStore,
    secrets: botSecrets,
    requestSecret: (botId, name, purpose, site) => chatService.requestSecret(botId, name, purpose, site),
    publicBaseUrl: config.publicBaseUrl,
});
// Only the owner's instance inside the hub manages people through the hub.
const peopleAdmin = hubConfig?.role === 'owner' ? new HubClient(hubConfig) : undefined;
// The bots use these through their provider tools, and the owner through the provider routes of the web app.
const providerTools: ProviderToolDependencies = {
    available: availableBaseProviders,
    listAccounts: () => accountManager.listAccounts(),
    labelFor: accountId => accountManager.labelFor(accountId),
    accountLabelFor: accountId => accountManager.accountLabelFor(accountId),
    renameAccount: (accountId, label) => accountManager.renameAccount(accountId, label),
    isDisconnected: provider => setup.isDisconnected(provider) || (!isPrimaryProviderAccount(provider) && !accountManager.hasAccount(provider)),
    disconnect: provider => providerRunner.disconnect(provider, async () => {
        try {
            await setup.disconnect(provider);
        } finally {
            if (isPrimaryProviderAccount(provider)) {
                acpProviders.forgetStatus(provider as ProviderId);
            } else {
                accountManager.forgetStatus(provider);
            }

            providerModelCatalogs.clear(provider);
            providerUsage.clear(provider);
            if (provider === 'chatgpt') {
                chatgptCheckedAt = 0;
            } else if (provider === 'claude') {
                claudeModels.forget();
            } else if (provider === 'gemini') {
                agyModels?.forget();
            }
        }
    }),
    connected: () => connectedProviders.read(),
    connectedProviders,
    checkConnected: () => setup.connectedProviders(),
    providerFor: botId => providerChoices.forBot(botId),
    setProvider: (botId, provider) => providerChoices.setForBot(botId, provider),
    offerProviders: async (provider, connectOptions) => {
        if (provider !== undefined && (connectOptions?.addAccount === true || connectOptions?.accountLabel !== undefined)) {
            const target = await accountManager.prepareNewAccount(provider, connectOptions.accountLabel);

            await setup.offerProviders(provider, target);

            return target.id;
        }

        await setup.offerProviders(provider);

        return undefined;
    },
    connectionVersion: () => setup.connectionVersion(),
    usage: async () => {
        const connected = await connectedProviders.read();

        return providerUsage.read(connected);
    },
    usageStream: (providers, onSummary, options) => providerUsage.readStream(providers, onSummary, options),
    usageOf: async (provider) => {
        const [summary] = await providerUsage.read([provider]);

        return summary;
    },
};
const actionLogPath = join(dataDir, 'actions.log');
const actionLog = new ActionLog(actionLogPath);
const ACTION_LOG_PRUNE_MS = 24 * 60 * 60 * 1000;
const actionLogPrune = setInterval(() => {
    actionLog.prune();
}, ACTION_LOG_PRUNE_MS);

// An instance may sleep for days, so the log is also pruned at each start.
actionLogPrune.unref();
actionLog.prune();

// A meeting has its own transcriber and folder, so a voice message never waits for it. A stop leaves audio behind, so it is cleared at each start.
const meetingWorkDir = join(dataDir, 'meeting-jobs');

await rm(meetingWorkDir, { recursive: true, force: true });

const meetingPrograms = config.voicePrograms;
const transcribeMeeting = createVoiceTranscriber({ workDir: meetingWorkDir, programs: meetingPrograms });
const MEETING_ENDED_MESSAGE = 'The meeting you were recording has ended. Leave the call if you are still in it, read the transcript, post a short summary with the action items and share the file. Transcript:';
// The transcript goes to the bot's upload folder, which it can read. chatService is set below, before a meeting can start.
const meetingRecorder = browser === undefined
    ? undefined
    : new MeetingRecorder({
            browser,
            transcribe: transcribeMeeting,
            saveTranscript: async (botId, fileName, text) => {
                const file = new File([text], fileName, { type: 'text/markdown' });
                const uploadDir = chatService.uploadDirFor(botId);
                const saved = await saveFiles(uploadDir, [file]);

                return saved[0]?.absolutePath ?? '';
            },
            onEnded: (botId, transcriptPath) => {
                chatService.sendMessage(botId, `${MEETING_ENDED_MESSAGE} ${transcriptPath}`, 'routine')
                    .catch(() => {
                        console.error('Could not tell the bot that its meeting ended.');
                    });
            },
        });
const chatService: ChatService = new ChatService({
    meetingRecorder,
    actionLog,
    notifyOwner: notice => pushNotifier.notify(notice),
    passkeys,
    peopleAdmin,
    telegram: telegramBridge,
    discord: discordBridge,
    botStore,
    channelStore,
    messageStore,
    settingsStore: settings,
    runner: providerRunner,
    dataDir,
    agentUser,
    claudeConfigDir,
    browser,
    desktopInput,
    botSecrets,
    bitwarden: bitwardenVault,
    emailPasswordStore: emailAccountService,
    emailAccountService,
    emailSender,
    ruleStore,
    skillStore,
    routineStore,
    taskStore,
    modelStore,
    limitStore,
    screen,
    webhookStore,
    templateGallery,
    providerTools,
    providerModelCatalogs,
    providerCommands,
    workSettings,
    watchStore,
    triggerStore,
    triggerDeps: createSourceDeps(botSecrets, connectedApps),
    connectedApps,
    aiMemory,
    ...(memoryGateAddress === undefined ? {} : { openMemoryGate: review => appProxy.openCallGate(memoryGateAddress, review) }),
    memorySettings,
    integrationService,
    browserAllowStore,
    whatsapp: whatsappSetup,
    webhookBaseUrl: config.publicBaseUrl,
    maxUploadBytes: config.maxUploadBytes,
    uploadRetentionMs: config.uploadRetentionMs,
    webhookRefusals,
    webhookDeliveries,
    toolCallReviewer,
    ...(githubProxy === undefined ? {} : { githubEnvironment: botId => githubProxy.environmentFor(botId), forgetGithub: botId => githubProxy.forget(botId) }),
});
const bots = await botStore.list();
const firstBot = bots[0];

const botIds = bots.map(bot => bot.id);

if (firstBot === undefined) {
    throw new Error('The default bot is missing.');
}

const setup: SetupConversation = new SetupConversation({
    botId: firstBot.id,
    chat: chatService,
    messages: messageStore,
    settings,
    vault,
    startLogin: () => startClaudeLogin(authOptions),
    authStatus: () => getClaudeAuthStatus(authOptions),
    startLoginFor: accountId => accountManager.startClaudeLoginFor(accountId),
    authStatusFor: accountId => accountManager.claudeAuthStatusFor(accountId),
    ...(!agentUser && process.platform === 'darwin' ? {} : { signOutFor: (accountId: ProviderAccountId) => accountManager.signOutClaudeFor(accountId) }),
    signInFor: accountId => accountManager.signInFor(accountId),
    apiKeyFor: accountId => accountManager.apiKeyFor(accountId),
    extraAccounts: () => accountManager.listPersistedExtras(),
    onAccountConnected: account => accountManager.onAccountConnected(account),
    onAccountDisconnected: accountId => accountManager.onAccountDisconnected(accountId),
    checkKey: checkApiKey,
    // Local sign-out is refused on macOS, so setup does not offer it there.
    ...(!agentUser && process.platform === 'darwin' ? {} : { signOut: () => signOutClaude(authOptions) }),
    localMode: !agentUser,
    useProvider: provider => providerChoices.setForBot(firstBot.id, provider),
    noBrowser: isReusedGateBusy ? 'leftover' : noBrowserReason,
    signIns: [...(chatgptSignIn === undefined ? [] : [chatgptSignIn]), ...acpProviders.signIns],
    apiKeys: [
        ...(openaiKeyProxy === undefined
            ? []
            : [{
                    id: 'chatgpt' as const,
                    label: 'OpenAI',
                    site: 'the OpenAI platform',
                    secretName: OPENAI_KEY_NAME,
                    checkKey: (key: string) => checkKeyAt('https://api.openai.com/v1/models', BEARER, key),
                }]),
        ...acpProviders.apiKeys,
    ],
    connect: async (mode, method) => {
        const accountId: ProviderAccountId = mode === 'subscription' || mode === 'apiKey' ? 'claude' : mode;
        const baseProvider = baseProviderOf(accountId) ?? 'claude';

        // The first provider the owner connects is the default of every bot without its own choice.
        if (await settings.get('provider.default') === undefined) {
            await providerChoices.setDefault(accountId);
        }

        if (accountId !== 'claude') {
            if (method !== undefined) {
                await settings.set(`provider.method.${accountId}`, method);
                providerModelCatalogs.useMethod(accountId, method);
            }

            if (baseProvider === 'claude') {
                accountManager.forgetStatus(accountId);
            }

            return;
        }

        if (mode === 'apiKey') {
            connection.proxy ??= await startKeyProxy({ vault, secretName: API_KEY_NAME });
            environment.ANTHROPIC_BASE_URL = connection.proxy.url;
            environment.ANTHROPIC_API_KEY = 'cloudbot-key-proxy';
        } else {
            delete environment.ANTHROPIC_BASE_URL;
            delete environment.ANTHROPIC_API_KEY;
        }

        // The CLI lists more models for a signed-in account than for an API key, so the list is read again.
        claudeModels.forget();
        void offerClaudeModels();
    },
});

chatService.setSetup(setup);
await telegramBridge.resume(botIds);
await discordBridge.resume(botIds);
await connectedApps.start();

// The browser starts after the gate listens, so it gets the gate's real port. Only a new local browser is started here.
const localBrowserServerEnvironment = inheritedEnvironment();
const localBrowser = localPlan.kind === 'start' && browserGate !== undefined
    ? new DesktopSupervisor({
            desktopCommand: buildLocalBrowserCommand(localPlan.browserPath, { profileDir: localProfileDir, gatePort: browserGate.listeningPort }),
            spawnFunction: createLocalBrowserSpawn(localProfileDir, localBrowserServerEnvironment),
        })
    : undefined;

if (browserGate !== undefined && desktop === undefined) {
    saveLocalGatePort(localProfileDir, browserGate.listeningPort);
}

const memoryBackups = aiMemory === undefined
    ? undefined
    : new AiMemoryBackupService({
            dataDir,
            aiMemory,
            driveClient: new GoogleDriveBackupClient({ connectedApps }),
            settings,
        });

const memoryProfileClient = aiMemory === undefined
    ? undefined
    : new AiMemoryProfileClient({
            aiMemory,
            isGroup: isGroupInstance,
            fetchFunction: aiMemory.fetchLocal,
        });

const listMainBotsForMemory = async (): Promise<Array<{ id: string; name: string }>> => {
    const allBots = await botStore.list();

    return allBots.map(bot => ({ id: bot.id, name: bot.name }));
};

const memoryMaintenance = aiMemory === undefined
    ? undefined
    : new AiMemoryMaintenanceService({
            aiMemory,
            listBots: listMainBotsForMemory,
            settings,
            fetchFunction: aiMemory.fetchLocal,
            onActionableReport: async (_report, summaryText) => {
                await pushNotifier.notify({
                    kind: 'done',
                    botId: firstBot.id,
                    botName: 'Memory health check',
                    messageId: undefined,
                    body: summaryText,
                });
            },
        });

// Before starting ai-memory, check if an existing database was last opened by a different or unknown binary version.
// When so, save a verified local pre-upgrade copy first. If that copy fails, keep ai-memory stopped so the new binary
// never migrates an unbacked-up database silently.
if (aiMemory !== undefined && memoryBackups !== undefined) {
    const preStart = await memoryBackups.prepareBeforeStart();

    if (preStart.canStart) {
        aiMemory.start();
    }

    // Always arm the schedule so daily backups and weekly report-only health checks resume automatically if recovered later.
    memoryBackups.startSchedule();
    memoryMaintenance?.startSchedule();
}

localBrowser?.start();

// A private address must fail at the gate. The browser tools stay off until it does, also for a reused browser.
// The check keeps retrying until it passes, and stops when the server shuts down.
const gateController = new AbortController();

if (localTools.gateProbe !== undefined && browser !== undefined && browserGate !== undefined) {
    void verifyLocalBrowserGate(localTools.gateProbe, browser, { signal: gateController.signal });
}

const routineScheduler = new RoutineScheduler({
    routineStore,
    sendMessage: (botId, text, source, routineId) => chatService.sendMessage(botId, text, source, undefined, undefined, routineId),
    isReady: () => setup.isDone(),
});

// Page watches wake the bot through the same routine turns, so they use the routines model and effort.
const watchScheduler = new WatchScheduler({
    watchStore,
    fetchPage: url => fetchWatchedPage(url),
    sendMessage: (botId, text) => chatService.sendMessage(botId, text, 'routine'),
    isReady: () => setup.isDone(),
});

// App triggers wake the bot the same way, through routine turns.
const appTriggerScheduler = new AppTriggerScheduler({
    triggerStore,
    deps: createSourceDeps(botSecrets, connectedApps),
    sendMessage: (botId, text) => chatService.sendMessage(botId, text, 'routine'),
    isReady: () => setup.isDone(),
});

const emailPoller = new EmailPoller({
    accountStore: emailAccountStore,
    passwordStore: emailPasswordStore,
    reader: new ImapEmailReader(),
    sendMessage: (botId, text, emailDeliveryId) => chatService.sendEmailTask(botId, text, emailDeliveryId),
    postNotice: (botId, text, emailDeliveryId) => chatService.postEmailNotice(botId, text, emailDeliveryId),
    isReady: () => setup.isDone(),
});

// Queued messages and usage limit waits from the last run continue before the first request.
await chatService.resumeQueue();
routineScheduler.start();
watchScheduler.start();
appTriggerScheduler.start();
emailPoller.start();

function cleanUploads(): void {
    chatService.cleanUploads()
        .catch(() => {
            console.error('Could not clean up old uploads.');
        });
}

// Old uploads are removed on start and once a day.
cleanUploads();

const cleanupTimer = setInterval(cleanUploads, CLEANUP_INTERVAL_MS);

cleanupTimer.unref();

// A job that a stop cut short leaves its audio behind, so that folder is cleared at each start.
const voiceWorkDir = join(dataDir, 'voice-jobs');

await rm(voiceWorkDir, { recursive: true, force: true });

const voicePrograms = config.voicePrograms;
const transcribeVoice = createVoiceTranscriber({ workDir: voiceWorkDir, programs: voicePrograms });
const voiceCallConfig = new VoiceCallConfig({ vault, settings });
const voiceCallBotBridge = new VoiceCallBotBridge({ chat: chatService });
const memorySettingsRoutesConfig = aiMemory === undefined || memoryProfileClient === undefined || memoryMaintenance === undefined
    ? undefined
    : {
            memorySettings,
            profileClient: memoryProfileClient,
            maintenance: memoryMaintenance,
            listBots: listMainBotsForMemory,
            isServiceReady: () => aiMemory.isReady(),
            applyRetentionDays: (days: number) => aiMemory.setObservationRetentionDays(days),
        };
const app = createApp({ actionLog, memoryBackups, memorySettings: memorySettingsRoutesConfig, appUpdater: peopleAdmin, transcribeVoice, voiceCallConfig, push: { store: pushSubscriptionStore, publicKey: pushNotifier.publicKey }, version, publicUrl: config.publicUrl, publicBaseUrl: config.publicBaseUrl, hubConfig, agentUser, maxUploadBytes: config.maxUploadBytes, access, passkeys, hubSecret: hubConfig?.secret, hubRole: hubConfig?.role, personName: hubConfig?.personName, peopleAdmin, groupsAdmin: peopleAdmin, chatService, channelStore, botStore, ruleStore, routineStore, modelStore, providerModelCatalogs, workSettings, providers: providerTools, setupBotId: firstBot.id, limitStore, webhookStore, webhookRefusals, webhookDeliveries, watchStore, triggerStore, connectedApps, appOAuth, bitwardenVault, githubSecrets: botSecrets, whatsappStore, whatsappSecrets: botSecrets, isReady: () => setup.isDone(), screen, screenView: desktop === undefined ? 'screencast' : 'vnc' });

// With no session yet there is no owner, so a new setup link is printed on every start.
// Only the hash of the code is stored, so a link lost in an earlier run is replaced, not reprinted.
if (hubConfig === undefined) {
    const hasSession = await access.hasSession();

    if (!hasSession) {
        const setupCode = await access.issueSetupCode();
        const setupLink = buildSetupLink(setupCode, process.env);

        console.log(`Open this link to make this browser the owner: ${setupLink}`);
    }
}

const server = serve({ fetch: app.fetch, port, hostname: host }, (address) => {
    // The address the socket really got, so a HOST that was changed on purpose shows in the log.
    const listenHost = address.family === 'IPv6' ? `[${address.address}]` : address.address;

    console.log(`CloudBot is listening on http://${listenHost}:${String(address.port)}`);
    void setup.start()
        .then(() => {
            if (setup.isClaudeConnected()) {
                void offerClaudeModels();
            }

            // Warm the shared provider check cache in the background so opening the menu does not wait.
            if (setup.isDone()) {
                void connectedProviders.read()
                    .catch(() => undefined);
            }

            return chatService.publishStartEnded();
        })
        .catch(() => {
            console.error('Could not start Claude setup.');
        });
});

// The live view is VNC on the desktop. Local runs show the browser's own frames instead.
// The owner's public address may differ from the host the panel is opened on, so its host is allowed too.
const publicUrl = config.publicUrl;

if (desktop !== undefined) {
    const mobileSites = new MobileSites({ devtoolsUrl: DESKTOP_DEVTOOLS_URL });

    attachVncProxy({ server: server as Server, access, hubSecret: hubConfig?.secret, screen, publicUrl, mobileSites, holdDesktop });
} else if (browser !== undefined) {
    attachScreencast({ server: server as Server, access, hubSecret: hubConfig?.secret, browser, screen, publicUrl });
}

attachVoiceLiveProxy({
    server: server as Server,
    access,
    hubSecret: hubConfig?.secret,
    isGroup: isGroupInstance,
    publicUrl,
    config: voiceCallConfig,
    botBridge: voiceCallBotBridge,
});

function shutdown(): void {
    clearInterval(cleanupTimer);
    routineScheduler.stop();
    watchScheduler.stop();
    appTriggerScheduler.stop();
    emailPoller.stop();
    desktop?.stop();
    memoryMaintenance?.stopSchedule();
    memoryBackups?.stopSchedule();
    aiMemory?.stop();
    localBrowser?.stop();
    gateController.abort();
    void browserGate?.close();
    void appProxy.close();
    void telegramBridge.close();
    void discordBridge.close();
    void githubProxy?.close();
    // The certificate's public folder is removed on exit. Its key was only on disk in a private folder while openssl ran.
    if (githubCertificate !== undefined) {
        void removeLoopbackCertificate(githubCertificate);
    }
    setup.close();
    server.close();
    (server as Server).closeAllConnections();
    void connection.proxy?.close();
    void acpProviders.close();
    void openaiKeyProxy?.close();
    // The CLI processes stop first, so no tool call reaches the loopback server after it closes.
    // The loopback closes even when a stop fails, so the port is never left open.
    void providerRunner.close()
        .catch((error: unknown) => {
            console.error('Could not stop the CLI processes:', error);
        })
        .then(() => loopback.close())
        .catch((error: unknown) => {
            console.error('Could not close the loopback server:', error);
        });
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
server.once('close', () => {
    setup.close();
});
