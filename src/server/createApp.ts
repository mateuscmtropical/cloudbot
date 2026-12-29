import { existsSync } from 'node:fs';

import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import type { Context, MiddlewareHandler } from 'hono';
import { setCookie } from 'hono/cookie';

import { readActingPerson } from './access/hubSession.ts';
import type { ActingPerson } from './access/hubSession.ts';
import { readPublicHost, requireSameOrigin } from './access/requireSameOrigin.ts';
import { requireSession, SESSION_COOKIE_NAME } from './access/requireSession.ts';
import { createSecurityHeaders } from './access/securityHeaders.ts';
import type { AccessErrorResponse } from './access/requireSession.ts';
import type { SetupAccess } from './access/SetupAccess.ts';
import { createPasskeyRoutes } from './access/createPasskeyRoutes.ts';
import type { PasskeyService } from './access/PasskeyService.ts';
import { readPublicBaseUrl } from './access/setupLinkUrl.ts';
import type { PeopleAdmin } from './people/PeopleAdmin.ts';
import type { ActionLog } from './logs/ActionLog.ts';
import { createActionLogRoutes } from './logs/createActionLogRoutes.ts';
import type { AiMemoryBackupService } from './memory/AiMemoryBackupService.ts';
import { createMemoryBackupRoutes } from './memory/createMemoryBackupRoutes.ts';
import { createMemorySettingsRoutes } from './memory/createMemorySettingsRoutes.ts';
import type { MemorySettingsRoutesOptions } from './memory/createMemorySettingsRoutes.ts';
import { createAppUpdateRoutes } from './people/createAppUpdateRoutes.ts';
import type { AppUpdater } from './people/createAppUpdateRoutes.ts';
import { createPeopleRoutes } from './people/createPeopleRoutes.ts';
import { createGroupRoutes } from './people/createGroupRoutes.ts';
import type { GroupsAdmin } from './people/createGroupRoutes.ts';
import { createMyGroupsRoute, fetchMyGroups } from './people/createMyGroupsRoute.ts';
import { createUsageRoutes, fetchHubUsage } from './usage/createUsageRoutes.ts';
import { HUB_MY_USAGE_PATH, HUB_USAGE_PATH } from '../shared/hubProtocol.ts';
import type { InstanceUsage, ServerUsage } from '../shared/usageTypes.ts';
import type { PersonRole } from '../shared/peopleTypes.ts';
import type { HubConfig } from './people/hubConfig.ts';

import { createChannelRoutes } from './channels/createChannelRoutes.ts';
import { createChatRoutes, describeDeleteRefusal } from './chat/createChatRoutes.ts';
import type { ChatService } from './chat/ChatService.ts';
import { createBotTemplateRoute } from './hub/createBotTemplateRoute.ts';
import { createHubActivityRoutes } from './hub/createHubActivityRoutes.ts';
import { hasAgentProgramListening } from './hub/listeningPrograms.ts';
import { readHubActivitySources } from './hub/readHubActivitySources.ts';
import type { BotStore } from './store/BotStore.ts';
import type { ChannelStore } from './store/ChannelStore.ts';
import { createScreenRoutes } from './desktop/createScreenRoutes.ts';
import type { ScreenViewName } from '../shared/chatTypes.ts';
import type { ScreenHolder } from './desktop/ScreenHolder.ts';
import { createPushRoutes } from './push/createPushRoutes.ts';
import type { PushRoutesOptions } from './push/createPushRoutes.ts';
import { createRuleRoutes } from './rules/createRuleRoutes.ts';
import { createAppRoutes } from './apps/createAppRoutes.ts';
import type { AppSignInOptions } from './apps/createAppRoutes.ts';
import { APP_OAUTH_CALLBACK_PATH } from '../shared/connectedApps.ts';
import { createAppOAuthCallbackRoutes } from './apps/createAppOAuthCallbackRoutes.ts';
import type { AppOAuth } from './apps/AppOAuth.ts';
import { createBitwardenRoutes } from './bitwarden/createBitwardenRoutes.ts';
import { createGithubTokenRoutes } from './github/createGithubTokenRoutes.ts';
import type { GithubTokenRoutesOptions } from './github/createGithubTokenRoutes.ts';
import type { BitwardenVault } from './bitwarden/BitwardenVault.ts';
import type { ConnectedApps } from './apps/ConnectedApps.ts';
import { createLimitRoutes } from './limits/createLimitRoutes.ts';
import { createModelRoutes } from './models/createModelRoutes.ts';
import { createProviderRoutes } from './providers/createProviderRoutes.ts';
import type { ProviderToolDependencies } from './providers/createProviderTools.ts';
import type { ProviderModelCatalogs } from './providers/ProviderModelCatalogs.ts';
import { createWorkSettingsRoutes } from './providers/createWorkSettingsRoutes.ts';
import type { WorkSettings } from './providers/WorkSettings.ts';
import { createRoutineRoutes } from './routines/createRoutineRoutes.ts';
import type { LimitStore } from './store/LimitStore.ts';
import type { ModelStore } from './store/ModelStore.ts';
import type { RoutineStore } from './store/RoutineStore.ts';
import type { RuleStore } from './store/RuleStore.ts';
import type { WebhookStore } from './store/WebhookStore.ts';
import type { WatchStore } from './store/WatchStore.ts';
import type { AppTriggerStore } from './store/AppTriggerStore.ts';
import { createTriggerRoutes } from './triggers/createTriggerRoutes.ts';
import { createWatchRoutes } from './watches/createWatchRoutes.ts';
import { createWebhookHookRoutes } from './webhooks/createWebhookHookRoutes.ts';
import { createWebhookRoutes } from './webhooks/createWebhookRoutes.ts';
import { DeliveryMemory, WebhookRefusalLog } from './webhooks/webhookMemory.ts';
import type { WhatsAppStore } from './store/WhatsAppStore.ts';
import { createVoiceRoutes } from './voice/createVoiceRoutes.ts';
import type { TranscribeAudio } from './voice/transcribeAudio.ts';
import { createVoiceCallRoutes } from './voice/createVoiceCallRoutes.ts';
import type { VoiceCallConfig } from './voice/VoiceCallConfig.ts';
import { createWhatsAppWebhookRoutes } from './whatsapp/createWhatsAppWebhookRoutes.ts';
import type { WhatsAppSecretReader } from './whatsapp/whatsappSecrets.ts';

interface HealthResponse {
    status: 'ok';
    version: string;
}

interface AppOptions {
    version: string;
    access: SetupAccess;
    hubSecret?: string | undefined;
    // The hub this instance belongs to. Without it, the instance runs on its own and the hub routes are not served.
    hubConfig?: HubConfig | undefined;
    // The role of this instance inside a hub. Without it, the instance runs on its own.
    hubRole?: PersonRole | undefined;
    // The signed-in person's configured display name, shown in the bot list when this instance belongs to a hub.
    personName?: string | undefined;
    // Passkey sign-in. Without it only the setup link signs the owner in.
    passkeys?: PasskeyService | undefined;
    // Only on the owner's instance inside the hub. It adds and removes people through the hub.
    peopleAdmin?: PeopleAdmin | undefined;
    // Only on the owner's instance inside the hub. It makes shared groups and sends bots to them.
    groupsAdmin?: GroupsAdmin | undefined;
    // Only on the owner's instance inside the hub. It starts an update of the whole install.
    appUpdater?: AppUpdater | undefined;
    webRoot?: string;
    // What the bots did, for the owner's action log screen. Without it the route is not served.
    actionLog?: ActionLog;
    // Backup and restore for long-term memory (ai-memory). Served only when ai-memory is active.
    memoryBackups?: Pick<AiMemoryBackupService, 'overview' | 'createBackup' | 'restoreBackup'> | undefined;
    // Capture toggles, retention, owner profile controls and report-only maintenance for ai-memory.
    memorySettings?: Omit<MemorySettingsRoutesOptions, 'readActing' | 'isGroup'> | undefined;
    chatService?: ChatService;
    // The channels the owner can see and post in. Without both stores the channel routes are not served.
    channelStore?: ChannelStore;
    botStore?: BotStore;
    ruleStore?: RuleStore;
    routineStore?: RoutineStore;
    modelStore?: ModelStore;
    providerModelCatalogs?: ProviderModelCatalogs;
    workSettings?: WorkSettings;
    // The AI providers the owner can pick for a bot, and the bot whose chat holds the sign-in. Without both the provider routes are not served.
    providers?: ProviderToolDependencies;
    setupBotId?: string;
    limitStore?: LimitStore;
    webhookStore?: WebhookStore;
    // The WhatsApp number each bot receives from. With the secrets, the public Meta webhook route is served.
    whatsappStore?: WhatsAppStore;
    whatsappSecrets?: WhatsAppSecretReader;
    // The refused webhook calls, shared with the ChatService so the bot sees them too. Without it a new log is used.
    webhookRefusals?: WebhookRefusalLog;
    // The delivery ids of each webhook, shared by the call route and the owner routes. Without it a new memory is used.
    webhookDeliveries?: DeliveryMemory;
    watchStore?: WatchStore;
    triggerStore?: AppTriggerStore;
    // The remote MCP servers the owner connected. Without it the owner's app routes are not served.
    connectedApps?: ConnectedApps;
    // The sign-in through the server's own page. The redirect address is the one the server sends the owner back to.
    appOAuth?: AppOAuth;
    // The owner's Bitwarden account of each bot. With the chat service, the routes that save and test it are served.
    bitwardenVault?: BitwardenVault;
    // The secrets of each bot. With the chat service, the routes of the GitHub card are served.
    githubSecrets?: GithubTokenRoutesOptions['secrets'];
    // The address new webhook URLs start with. Without it the server's own address is used.
    publicBaseUrl?: string;
    // CLOUDBOT_PUBLIC_URL. Requests that change state may also come from the host of this address.
    publicUrl?: string | undefined;
    // Webhook calls wait for the setup to finish. Without it the server is always ready.
    isReady?: () => boolean;
    screen?: ScreenHolder;
    // The live view of the screen. Docker uses VNC, and local mode uses the browser's frames.
    screenView?: ScreenViewName;
    // The browsers that turned notifications on, and the public key they subscribe with. Without it the push routes are not served.
    push?: PushRoutesOptions;
    // Turns a recording into text for browsers without speech recognition. Without it the voice route is not served.
    transcribeVoice?: TranscribeAudio;
    // Live voice call settings and server-side Gemini API key storage. Without it the live voice config routes are not served.
    voiceCallConfig?: VoiceCallConfig;
    // The largest upload in bytes. Without it the default size is used.
    maxUploadBytes?: number | undefined;
    // The Linux user the agent runs as. Without it the owner's own account runs the agent.
    agentUser?: string | undefined;
}

const DEFAULT_WEB_ROOT = 'dist/web';
const API_PREFIX = '/api/';
const SESSION_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;
const SESSION_COOKIE_OPTIONS = {
    httpOnly: true,
    secure: true,
    sameSite: 'Strict',
    path: '/',
    maxAge: SESSION_MAX_AGE_SECONDS,
} as const;

// Vite names every file under assets after a hash of its content, so a browser may keep those for good.
// Every other file, such as index.html, is checked again on each visit, so a new build shows at once.
const HASHED_ASSET_PREFIX = '/assets/';
const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';
const REVALIDATE_CACHE = 'no-cache';
const NO_STORE = 'no-store';

function skipApiRoutes(serve: MiddlewareHandler): MiddlewareHandler {
    return (context, next) => {
        if (context.req.path.startsWith(API_PREFIX)) {
            return next();
        }

        if (!context.req.path.startsWith(HASHED_ASSET_PREFIX)) {
            context.header('Cache-Control', REVALIDATE_CACHE);

            return serve(context, next);
        }

        context.header('Cache-Control', IMMUTABLE_CACHE);

        // A missing asset, such as a chunk of an older build, never falls back to index.html.
        // That page would be kept for a year under the asset's name.
        return serve(context, () => {
            context.header('Cache-Control', NO_STORE);
            context.res = context.body(null, 404);

            return Promise.resolve();
        });
    };
}

// The server sends the owner back to the address the owner opens CloudBot at.
function createSignInOptions(oauth: AppOAuth, chatService: Pick<ChatService, 'hasBot'>, publicBaseUrl: string | undefined): AppSignInOptions {
    const baseUrl = publicBaseUrl ?? readPublicBaseUrl({});

    return { oauth, redirectUri: `${baseUrl}${APP_OAUTH_CALLBACK_PATH}`, hasBot: botId => chatService.hasBot(botId) };
}

function createApp(options: AppOptions): Hono {
    const app = new Hono();
    const webRoot = options.webRoot ?? DEFAULT_WEB_ROOT;
    const webhookRefusals = options.webhookRefusals ?? new WebhookRefusalLog();
    const webhookDeliveries = options.webhookDeliveries ?? new DeliveryMemory();
    const hubMode = options.hubConfig !== undefined;

    const publicHost = readPublicHost(options.publicUrl);
    const securityHeaders = createSecurityHeaders(publicHost);

    app.use('*', securityHeaders);

    // Health is registered before the session check, so it answers without a cookie.
    app.get('/api/health', (context) => {
        const body: HealthResponse = { status: 'ok', version: options.version };

        return context.json(body);
    });

    // A webhook call carries its own token in the URL, so this route is public. It sits outside the session check.
    if (options.chatService !== undefined && options.webhookStore !== undefined) {
        const chatService = options.chatService;
        const webhookHookRoutes = createWebhookHookRoutes({
            webhookStore: options.webhookStore,
            isReady: options.isReady ?? (() => true),
            sendMessage: (botId, text) => chatService.sendMessage(botId, text, 'webhook'),
            queuedWebhookTurns: botId => chatService.countQueuedWebhookTurns(botId),
            refusals: webhookRefusals,
            deliveries: webhookDeliveries,
        });

        app.route('/', webhookHookRoutes);
    }

    // Meta calls the WhatsApp webhook from outside, so this route also sits outside the session check.
    // Each call is checked against the app secret of its number before anything happens.
    if (options.chatService !== undefined && options.whatsappStore !== undefined && options.whatsappSecrets !== undefined) {
        const chatService = options.chatService;
        const whatsappRoutes = createWhatsAppWebhookRoutes({
            store: options.whatsappStore,
            secrets: options.whatsappSecrets,
            isReady: options.isReady ?? (() => true),
            sendMessage: (botId, text) => chatService.sendMessage(botId, text),
            postSystemNote: (botId, text) => chatService.postSystemNote(botId, text),
        });

        app.route('/', whatsappRoutes);
    }

    // The server's sign-in page sends the owner back here from another site, so the strict cookie is not sent.
    // The state of the sign-in, which only works once, checks the request instead.
    if (options.appOAuth !== undefined) {
        const callbackRoutes = createAppOAuthCallbackRoutes({ oauth: options.appOAuth });

        app.route('/', callbackRoutes);
    }

    // A shared group takes bot copies from the hub. The route checks the hub secret itself, before the browser checks below.
    if (options.hubRole === 'group' && options.hubSecret !== undefined && options.chatService !== undefined) {
        const groupChat = options.chatService;
        const botTemplateRoute = createBotTemplateRoute({ hubSecret: options.hubSecret, importTemplate: text => groupChat.importTemplateText(text) });

        app.route('/', botTemplateRoute);
    }

    const sessionCheck = requireSession(options.access, options.hubSecret);
    const sameOriginCheck = requireSameOrigin({ publicHost });

    // The origin check runs first, so a request from another page is refused before the cookie is read.
    app.use('/api/*', sameOriginCheck);
    app.use('/api/*', sessionCheck);

    // In a shared group the hub names the person who acts. Elsewhere nobody does.
    const readActing = (context: Context): ActingPerson | undefined => (options.hubRole === 'group' ? readActingPerson(context, options.hubSecret) : undefined);

    app.post('/api/providers/disconnect', async (context, next) => {
        if (options.hubRole === 'group' && readActing(context)?.role !== 'owner') {
            return context.json({ error: 'Only the group owner can disconnect providers.' }, 403);
        }

        return next();
    });

    app.patch('/api/providers/accounts/:id', async (context, next) => {
        if (options.hubRole === 'group' && readActing(context)?.role !== 'owner') {
            return context.json({ error: 'Only the group owner can rename provider accounts.' }, 403);
        }

        return next();
    });

    app.get('/api/hub-role', (context) => {
        const acting = readActing(context);

        return context.json({
            role: options.hubRole ?? 'standalone',
            ...(options.personName === undefined ? {} : { personName: options.personName }),
            ...(acting === undefined ? {} : { actingName: acting.name, groupRole: acting.role }),
        });
    });

    if (options.peopleAdmin !== undefined) {
        const peopleRoutes = createPeopleRoutes({ peopleAdmin: options.peopleAdmin });

        app.route('/', peopleRoutes);
    }

    if (options.groupsAdmin !== undefined && options.chatService !== undefined) {
        const ownerChat = options.chatService;
        const groupRoutes = createGroupRoutes({
            groupsAdmin: options.groupsAdmin,
            exportBot: botId => ownerChat.exportTemplateText(botId),
            removeBot: async (botId) => {
                const outcome = await ownerChat.deleteBot(botId);

                return outcome === 'deleted' ? outcome : describeDeleteRefusal(outcome);
            },
        });

        app.route('/', groupRoutes);
    }

    // A group has no groups of its own. Every person's CloudBot in a hub lists the groups they are in.
    const personHub = options.hubRole === 'group' ? undefined : options.hubConfig;

    if (personHub !== undefined) {
        const myGroupsRoute = createMyGroupsRoute(() => fetchMyGroups(personHub));

        app.route('/', myGroupsRoute);

        const usageRoutes = createUsageRoutes({
            readOwn: () => fetchHubUsage<InstanceUsage>(personHub, HUB_MY_USAGE_PATH),
            ...(personHub.role === 'owner' ? { readServer: () => fetchHubUsage<ServerUsage>(personHub, HUB_USAGE_PATH) } : {}),
        });

        app.route('/', usageRoutes);
    }

    if (options.actionLog !== undefined) {
        const actionLogRoutes = createActionLogRoutes({ actionLog: options.actionLog });

        app.route('/', actionLogRoutes);
    }

    if (options.memoryBackups !== undefined) {
        const memoryBackupRoutes = createMemoryBackupRoutes({
            backups: options.memoryBackups,
            readActing,
            isGroup: options.hubRole === 'group',
        });

        app.route('/', memoryBackupRoutes);
    }

    if (options.memorySettings !== undefined) {
        const memorySettingsRoutes = createMemorySettingsRoutes({
            ...options.memorySettings,
            readActing,
            isGroup: options.hubRole === 'group',
        });

        app.route('/', memorySettingsRoutes);
    }

    if (options.appUpdater !== undefined) {
        const appUpdateRoutes = createAppUpdateRoutes({ appUpdater: options.appUpdater });

        app.route('/', appUpdateRoutes);
    }

    if (hubMode) {
        const activityRoutes = createHubActivityRoutes({
            readSources: () => readHubActivitySources({
                ...(options.botStore === undefined ? {} : { botStore: options.botStore }),
                ...(options.chatService === undefined ? {} : { chatService: options.chatService }),
                ...(options.routineStore === undefined ? {} : { routineStore: options.routineStore }),
                ...(options.watchStore === undefined ? {} : { watchStore: options.watchStore }),
                ...(options.triggerStore === undefined ? {} : { triggerStore: options.triggerStore }),
                ...(options.webhookStore === undefined ? {} : { webhookStore: options.webhookStore }),
                ...(options.whatsappStore === undefined ? {} : { whatsappStore: options.whatsappStore }),
                hasAgentProgram: () => hasAgentProgramListening({ agentUser: options.agentUser }),
                isReady: options.isReady ?? (() => true),
                ...(options.appOAuth === undefined ? {} : { hasAppSignIn: () => options.appOAuth?.hasPending() ?? false }),
            }),
        });

        app.route('/', activityRoutes);
    }

    // Chat routes sit behind the session check. The web fallback would otherwise answer them.
    if (options.chatService !== undefined) {
        const chatRoutes = createChatRoutes(options.chatService, { maxUploadBytes: options.maxUploadBytes, readActing });

        app.route('/', chatRoutes);
    }

    if (options.transcribeVoice !== undefined) {
        const voiceRoutes = createVoiceRoutes({ transcribe: options.transcribeVoice, maxUploadBytes: options.maxUploadBytes });

        app.route('/', voiceRoutes);
    }

    if (options.voiceCallConfig !== undefined) {
        const voiceCallRoutes = createVoiceCallRoutes({
            config: options.voiceCallConfig,
            isGroup: options.hubRole === 'group',
            readActing,
        });

        app.route('/', voiceCallRoutes);
    }

    if (options.channelStore !== undefined && options.botStore !== undefined) {
        const channelRoutes = createChannelRoutes({ channels: options.channelStore, bots: options.botStore, rounds: options.chatService, readActing });

        app.route('/', channelRoutes);
    }

    if (options.chatService !== undefined && options.ruleStore !== undefined) {
        const chatService = options.chatService;
        const ruleRoutes = createRuleRoutes({ ruleStore: options.ruleStore, hasBot: botId => chatService.hasBot(botId) });

        app.route('/', ruleRoutes);
    }

    if (options.connectedApps !== undefined) {
        const connectedAppRoutes = createAppRoutes({
            connectedApps: options.connectedApps,
            ...(options.chatService === undefined ? {} : { chatService: options.chatService }),
            ...(options.appOAuth === undefined || options.chatService === undefined ? {} : { signIn: createSignInOptions(options.appOAuth, options.chatService, options.publicBaseUrl) }),
        });

        app.route('/', connectedAppRoutes);
    }

    if (options.bitwardenVault !== undefined && options.chatService !== undefined) {
        const chatService = options.chatService;
        const bitwardenRoutes = createBitwardenRoutes({ vault: options.bitwardenVault, hasBot: botId => chatService.hasBot(botId) });

        app.route('/', bitwardenRoutes);
    }

    if (options.githubSecrets !== undefined && options.chatService !== undefined) {
        const githubTokenRoutes = createGithubTokenRoutes({ secrets: options.githubSecrets, chatService: options.chatService });

        app.route('/', githubTokenRoutes);
    }

    if (options.chatService !== undefined && options.routineStore !== undefined) {
        const chatService = options.chatService;
        const workSettings = options.workSettings;
        // Without work settings a routine cannot pick its own provider, so a provider is refused.
        const checkWorkChoice: WorkSettings['checkChoice'] = (botId, change) => workSettings === undefined ? Promise.resolve('This server cannot pick a provider for a routine.') : workSettings.checkChoice(botId, change);
        const routineRoutes = createRoutineRoutes({ routineStore: options.routineStore, hasBot: botId => chatService.hasBot(botId), checkWorkChoice });

        app.route('/', routineRoutes);
    }

    if (options.chatService !== undefined && options.webhookStore !== undefined) {
        const chatService = options.chatService;
        const publicBaseUrl = options.publicBaseUrl ?? readPublicBaseUrl({});
        const webhookRoutes = createWebhookRoutes({ webhookStore: options.webhookStore, hasBot: botId => chatService.hasBot(botId), publicBaseUrl, refusals: webhookRefusals, deliveries: webhookDeliveries });

        app.route('/', webhookRoutes);
    }

    if (options.chatService !== undefined && options.watchStore !== undefined) {
        const chatService = options.chatService;
        const watchRoutes = createWatchRoutes({ watchStore: options.watchStore, hasBot: botId => chatService.hasBot(botId) });

        app.route('/', watchRoutes);
    }

    if (options.chatService !== undefined && options.triggerStore !== undefined) {
        const chatService = options.chatService;
        const triggerRoutes = createTriggerRoutes({ triggerStore: options.triggerStore, hasBot: botId => chatService.hasBot(botId) });

        app.route('/', triggerRoutes);
    }

    if (options.chatService !== undefined && options.modelStore !== undefined) {
        const chatService = options.chatService;
        const modelRoutes = createModelRoutes({ modelStore: options.modelStore, hasBot: botId => chatService.hasBot(botId) });

        app.route('/', modelRoutes);
    }

    if (options.chatService !== undefined && options.modelStore !== undefined && options.providers !== undefined && options.setupBotId !== undefined) {
        const chatService = options.chatService;
        const providerRoutes = createProviderRoutes({ providers: options.providers, modelStore: options.modelStore, modelCatalogs: options.providerModelCatalogs, hasBot: botId => chatService.hasBot(botId), listSlashCommands: botId => chatService.listSlashCommands(botId, options.hubRole !== 'group'), permissionModes: { get: botId => chatService.getPermissionMode(botId), set: (botId, mode) => chatService.setPermissionMode(botId, mode) }, setupBotId: options.setupBotId, getLiveRuntime: botId => chatService.getLiveRuntime(botId), onModelChoiceChanged: botId => chatService.applyChatModelChoice(botId), ...(options.workSettings === undefined ? {} : { workSettings: options.workSettings }) });

        app.route('/', providerRoutes);
    }

    if (options.chatService !== undefined && options.workSettings !== undefined) {
        const chatService = options.chatService;
        const workRoutes = createWorkSettingsRoutes({ workSettings: options.workSettings, hasBot: botId => chatService.hasBot(botId) });

        app.route('/', workRoutes);
    }

    if (options.chatService !== undefined && options.limitStore !== undefined) {
        const chatService = options.chatService;
        const limitRoutes = createLimitRoutes({ limitStore: options.limitStore, hasBot: botId => chatService.hasBot(botId) });

        app.route('/', limitRoutes);
    }

    if (options.push !== undefined) {
        const pushRoutes = createPushRoutes(options.push);

        app.route('/', pushRoutes);
    }

    if (options.screen !== undefined) {
        const screenRoutes = createScreenRoutes(options.screen, options.screenView);

        app.route('/', screenRoutes);
    }

    if (options.passkeys !== undefined) {
        const passkeyRoutes = createPasskeyRoutes({ passkeys: options.passkeys, sessionCookieOptions: SESSION_COOKIE_OPTIONS, sameOriginCheck });

        app.route('/', passkeyRoutes);
    }

    app.get('/setup', async (context) => {
        if (hubMode) {
            return context.notFound();
        }

        const setupCode = context.req.query('code') ?? '';
        const sessionToken = await options.access.redeemSetupCode(setupCode);

        if (sessionToken === undefined) {
            const body: AccessErrorResponse = { error: 'This setup link is not valid. Ask the server for a new one.' };

            return context.json(body, 401);
        }

        setCookie(context, SESSION_COOKIE_NAME, sessionToken, SESSION_COOKIE_OPTIONS);

        return context.redirect('/');
    });

    // The web app is optional. Without a build the server only has the API.
    if (existsSync(webRoot)) {
        const serveFile = serveStatic({ root: webRoot });
        const serveIndex = serveStatic({ root: webRoot, path: 'index.html' });

        const serveFileUnlessApi = skipApiRoutes(serveFile);
        const serveIndexUnlessApi = skipApiRoutes(serveIndex);

        app.get('*', serveFileUnlessApi);
        // Unknown paths get index.html so the client-side router can take over.
        app.get('*', serveIndexUnlessApi);
    }

    return app;
}

export { createApp };
export type { AppOptions, HealthResponse };
