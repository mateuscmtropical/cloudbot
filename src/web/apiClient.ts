import type { ActionLogRecord } from '../shared/actionLogTypes.ts';
import type { MemoryBackupOverview, MemoryBackupResult, MemoryRestoreResult } from '../shared/memoryBackupTypes.ts';
import type {
    MemoryMaintenanceReport,
    MemoryProfileOverview,
    MemorySettingsOverview,
    UpdateMemorySettingsRequest,
} from '../shared/memorySettingsTypes.ts';
import type { BotMemory, BotRule, BotSummary, ChatEvent, ChatMessage, PendingUpload, ScreenHolderName, ScreenViewName, ThreadSummary } from '../shared/chatTypes.ts';
import type { MessageSearchHit } from '../shared/searchTypes.ts';
import type { BitwardenStatus, BitwardenTestResult } from '../shared/bitwarden.ts';
import type { GithubTokenStatus } from '../shared/githubToken.ts';
import type { AppSignInStart, ConnectedAppSummary } from '../shared/connectedApps.ts';
import type { BotRoutine } from '../shared/routineTypes.ts';
import type { BotTrigger } from '../shared/triggerTypes.ts';
import type { BotWatch } from '../shared/watchTypes.ts';
import type { BotWebhook, CreatedBotWebhook } from '../shared/webhookTypes.ts';
import type { TurnLimits } from '../shared/limitTypes.ts';
import type { ChannelDetail, ChannelPostView, ChannelSettings, ChannelSummary } from '../shared/channelTypes.ts';
import type { PermissionMode } from '../shared/permissionModes.ts';
import type {
    BotProviderSummary,
    ProviderChoiceSummary,
    ProviderConnectResponse,
    ProviderStreamSnapshotEvent,
    ProviderStreamUpdateEvent,
    ProviderUsageStreamPlanEvent,
    ProviderUsageSummary,
    SlashCommandSummary,
    WorkKindSummary,
} from '../shared/providerTypes.ts';

// A null provider follows the chat. A null model or effort uses the provider default.
interface WorkChoiceInput {
    provider: string | null;
    model: string | null;
    effort: string | null;
}
import type { PushKeyResponse, PushSubscriptionInput, PushUnsubscribeInput } from '../shared/pushTypes.ts';
import type { MascotLook } from '../shared/mascot.ts';
import type { VoiceCallConfigResponse, VoiceCallSettings } from '../shared/voiceCallTypes.ts';
import { compressImage } from './compressImage.ts';

const API_ROOT = '/api';

function botPath(botId: string, suffix: string): string {
    const encodedBotId = encodeURIComponent(botId);

    return `${API_ROOT}/bots/${encodedBotId}${suffix}`;
}

function messagePath(botId: string, messageId: string, suffix: string): string {
    const encodedMessageId = encodeURIComponent(messageId);

    return botPath(botId, `/messages/${encodedMessageId}${suffix}`);
}

interface ErrorResponseBody {
    error?: unknown;
}

class RequestFailedError extends Error {
    readonly status: number;
    // The server's own error text, shown to the user when present.
    readonly serverMessage: string | undefined;

    constructor(path: string, status: number, serverMessage?: string) {
        super(`Request to ${path} failed with status ${String(status)}`);
        this.name = 'RequestFailedError';
        this.status = status;
        this.serverMessage = serverMessage;
    }
}

function ensureOk(response: Response, path: string): void {
    if (!response.ok) {
        throw new RequestFailedError(path, response.status);
    }
}

async function readServerMessage(response: Response): Promise<string | undefined> {
    try {
        const body = (await response.json()) as ErrorResponseBody;

        return typeof body.error === 'string' ? body.error : undefined;
    } catch {
        return undefined;
    }
}

async function requestJson<ResponseBody>(path: string, init: RequestInit): Promise<ResponseBody> {
    const response = await fetch(path, init);

    if (!response.ok) {
        const serverMessage = await readServerMessage(response);

        throw new RequestFailedError(path, response.status, serverMessage);
    }

    const body = (await response.json()) as ResponseBody;

    return body;
}

function postJson<ResponseBody>(path: string, payload: unknown): Promise<ResponseBody> {
    const body = JSON.stringify(payload);
    const init: RequestInit = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body };

    return requestJson<ResponseBody>(path, init);
}

function listBots(): Promise<BotSummary[]> {
    const path = `${API_ROOT}/bots`;

    return requestJson<BotSummary[]>(path, {});
}

function listChannels(): Promise<ChannelSummary[]> {
    return requestJson<ChannelSummary[]>(`${API_ROOT}/channels`, {});
}

function getChannel(channelId: string): Promise<ChannelDetail> {
    const path = `${API_ROOT}/channels/${encodeURIComponent(channelId)}`;

    return requestJson<ChannelDetail>(path, {});
}

function createChannel(settings: ChannelSettings): Promise<ChannelSummary> {
    return postJson<ChannelSummary>(`${API_ROOT}/channels`, settings);
}

function updateChannel(channelId: string, settings: ChannelSettings): Promise<ChannelSummary> {
    const path = `${API_ROOT}/channels/${encodeURIComponent(channelId)}`;
    const init: RequestInit = { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(settings) };

    return requestJson<ChannelSummary>(path, init);
}

async function deleteChannel(channelId: string): Promise<void> {
    const path = `${API_ROOT}/channels/${encodeURIComponent(channelId)}`;
    const response = await fetch(path, { method: 'DELETE' });

    ensureOk(response, path);
}

function postChannelMessage(channelId: string, text: string): Promise<ChannelPostView> {
    const path = `${API_ROOT}/channels/${encodeURIComponent(channelId)}/messages`;

    return postJson<ChannelPostView>(path, { text });
}

// Stops the whole round of the channel. The server answers with whether a round was running.
function stopChannel(channelId: string): Promise<{ stopped: boolean }> {
    const path = `${API_ROOT}/channels/${encodeURIComponent(channelId)}/stop`;

    return postJson<{ stopped: boolean }>(path, {});
}

// The "+" button. The server makes the bot and opens its chat with the question about its name and job.
function createBot(): Promise<BotSummary> {
    return postJson<BotSummary>(`${API_ROOT}/bots`, {});
}

// Deletes the bot and everything of it. A refusal carries the server's reason, such as the last bot.
async function deleteBot(botId: string): Promise<void> {
    const path = botPath(botId, '');

    await requestJson<unknown>(path, { method: 'DELETE' });
}

// The chats of a bot: its own chat first, then its side chats.
function listThreads(botId: string): Promise<ThreadSummary[]> {
    const path = botPath(botId, '/threads');

    return requestJson<ThreadSummary[]>(path, {});
}

function createThread(botId: string): Promise<ThreadSummary> {
    const path = botPath(botId, '/threads');

    return postJson<ThreadSummary>(path, {});
}

async function deleteThread(botId: string, threadId: string): Promise<void> {
    const path = botPath(botId, `/threads/${encodeURIComponent(threadId)}`);

    await requestJson<unknown>(path, { method: 'DELETE' });
}

interface MessagePageRequest {
    beforeSequence?: number;
    limit?: number;
}

// An empty request sends no query string, so the server answers with its default page.
function buildPageQuery(page: MessagePageRequest): string {
    const searchParams = new URLSearchParams();

    if (page.beforeSequence !== undefined) {
        const beforeText = String(page.beforeSequence);

        searchParams.set('before', beforeText);
    }

    if (page.limit !== undefined) {
        const limitText = String(page.limit);

        searchParams.set('limit', limitText);
    }

    const queryText = searchParams.toString();

    return queryText === '' ? '' : `?${queryText}`;
}

function listMessages(botId: string, page: MessagePageRequest = {}): Promise<ChatMessage[]> {
    const path = botPath(botId, '/messages');
    const query = buildPageQuery(page);

    return requestJson<ChatMessage[]>(`${path}${query}`, { cache: 'no-store' });
}

function sendMessage(botId: string, text: string): Promise<ChatMessage> {
    const path = botPath(botId, '/messages');

    return postJson<ChatMessage>(path, { text });
}

function submitChoice(botId: string, messageId: string, choiceId: string): Promise<ChatMessage> {
    const path = messagePath(botId, messageId, '/choice');

    return postJson<ChatMessage>(path, { choiceId });
}

function submitCode(botId: string, messageId: string, code: string): Promise<ChatMessage> {
    const path = messagePath(botId, messageId, '/code');

    return postJson<ChatMessage>(path, { code });
}

// The secret goes straight to the server. Callers must not keep it.
function submitSecret(botId: string, messageId: string, value: string): Promise<ChatMessage> {
    const path = messagePath(botId, messageId, '/secret');

    return postJson<ChatMessage>(path, { value });
}

// Ends the reply. With endsBackgroundWork it ends the work beside the reply too.
async function stopTurn(botId: string, endsBackgroundWork = false): Promise<void> {
    const path = botPath(botId, endsBackgroundWork ? '/stop?scope=all' : '/stop');
    const response = await fetch(path, { method: 'POST' });

    ensureOk(response, path);
}

// Stops one running subagent or background task without ending the main turn or other tasks.
async function stopTask(botId: string, taskId: string): Promise<void> {
    const encodedTaskId = encodeURIComponent(taskId);
    const path = botPath(botId, `/tasks/${encodedTaskId}/stop`);
    const response = await fetch(path, { method: 'POST' });

    ensureOk(response, path);
}

async function uploadAttachments(botId: string, files: File[]): Promise<void> {
    const path = botPath(botId, '/attachments');
    const formData = new FormData();
    const compressions = files.map(compressImage);
    const preparedFiles = await Promise.all(compressions);

    preparedFiles.forEach((file) => {
        formData.append('files', file);
    });

    const response = await fetch(path, { method: 'POST', body: formData });

    if (!response.ok) {
        const serverMessage = await readServerMessage(response);

        throw new RequestFailedError(path, response.status, serverMessage);
    }
}

// Sends a recording and answers the words in it. The server keeps the audio only until the text is ready.
async function transcribeVoice(audio: Blob, language: string, signal: AbortSignal): Promise<string> {
    const encodedLanguage = encodeURIComponent(language);
    const formData = new FormData();

    formData.append('file', audio, 'voice');

    const body = await requestJson<{ text: string }>(`${API_ROOT}/voice/transcribe?language=${encodedLanguage}`, { method: 'POST', body: formData, signal });

    return body.text;
}

function getVoiceCallConfig(): Promise<VoiceCallConfigResponse> {
    return requestJson<VoiceCallConfigResponse>(`${API_ROOT}/voice/live/config`, { cache: 'no-store' });
}

function saveVoiceCallKey(apiKey: string): Promise<VoiceCallConfigResponse> {
    const body = JSON.stringify({ apiKey });

    return requestJson<VoiceCallConfigResponse>(`${API_ROOT}/voice/live/key`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body,
    });
}

function deleteVoiceCallKey(): Promise<VoiceCallConfigResponse> {
    return requestJson<VoiceCallConfigResponse>(`${API_ROOT}/voice/live/key`, { method: 'DELETE' });
}

async function updateVoiceCallSettings(settings: Partial<VoiceCallSettings>): Promise<VoiceCallSettings> {
    const body = JSON.stringify(settings);
    const response = await requestJson<{ settings: VoiceCallSettings }>(`${API_ROOT}/voice/live/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body,
    });

    return response.settings;
}

function listUploads(botId: string): Promise<PendingUpload[]> {
    const path = botPath(botId, '/uploads');

    return requestJson<PendingUpload[]>(path, {});
}

async function removeUpload(botId: string, uploadId: string): Promise<void> {
    const path = botPath(botId, `/uploads/${encodeURIComponent(uploadId)}`);
    const response = await fetch(path, { method: 'DELETE' });

    ensureOk(response, path);
}

interface ScreenStateResponse {
    holder: ScreenHolderName;
}

async function getScreenHolder(): Promise<ScreenHolderName> {
    const state = await requestJson<ScreenStateResponse>(`${API_ROOT}/desktop/screen`, {});

    return state.holder;
}

interface ScreenViewResponse {
    view: ScreenViewName;
}

async function getScreenView(): Promise<ScreenViewName> {
    const response = await requestJson<ScreenViewResponse>(`${API_ROOT}/desktop/view`, {});

    return response.view;
}

async function takeScreen(): Promise<ScreenHolderName> {
    const state = await requestJson<ScreenStateResponse>(`${API_ROOT}/desktop/screen/take`, { method: 'POST' });

    return state.holder;
}

async function releaseScreen(): Promise<ScreenHolderName> {
    const state = await requestJson<ScreenStateResponse>(`${API_ROOT}/desktop/screen/release`, { method: 'POST' });

    return state.holder;
}

interface NewRuleRequest {
    kind: BotRule['kind'];
    text: string;
    blockedTools: string[];
}

function listRules(botId: string): Promise<BotRule[]> {
    const path = botPath(botId, '/rules');

    return requestJson<BotRule[]>(path, {});
}

function addRule(botId: string, rule: NewRuleRequest): Promise<BotRule> {
    const path = botPath(botId, '/rules');

    return postJson<BotRule>(path, rule);
}

async function removeRule(botId: string, ruleId: string): Promise<void> {
    const path = botPath(botId, `/rules/${encodeURIComponent(ruleId)}`);
    const response = await fetch(path, { method: 'DELETE' });

    if (!response.ok) {
        const serverMessage = await readServerMessage(response);

        throw new RequestFailedError(path, response.status, serverMessage);
    }
}

function listRoutines(botId: string): Promise<BotRoutine[]> {
    const path = botPath(botId, '/routines');

    return requestJson<BotRoutine[]>(path, {});
}

async function removeRoutine(botId: string, routineId: string): Promise<void> {
    const path = botPath(botId, `/routines/${encodeURIComponent(routineId)}`);
    const response = await fetch(path, { method: 'DELETE' });

    if (!response.ok) {
        const serverMessage = await readServerMessage(response);

        throw new RequestFailedError(path, response.status, serverMessage);
    }
}

// The provider, model and effort of one routine. A null provider uses the choice for routines.
function setRoutineWork(botId: string, routineId: string, work: WorkChoiceInput): Promise<BotRoutine> {
    const path = botPath(botId, `/routines/${encodeURIComponent(routineId)}/work`);
    const init: RequestInit = { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(work) };

    return requestJson<BotRoutine>(path, init);
}

function listWebhooks(botId: string): Promise<BotWebhook[]> {
    const path = botPath(botId, '/webhooks');

    return requestJson<BotWebhook[]>(path, {});
}

// The response carries the URL. The caller shows it once and must not keep it.
function createWebhook(botId: string, name: string): Promise<CreatedBotWebhook> {
    const path = botPath(botId, '/webhooks');

    return postJson<CreatedBotWebhook>(path, { name });
}

function listTriggers(botId: string): Promise<BotTrigger[]> {
    const path = botPath(botId, '/triggers');

    return requestJson<BotTrigger[]>(path, {});
}

// Pauses or resumes one app trigger. Resuming records a new baseline.
function setTriggerEnabled(botId: string, triggerId: string, isEnabled: boolean): Promise<BotTrigger> {
    const path = botPath(botId, `/triggers/${encodeURIComponent(triggerId)}/enabled`);
    const init: RequestInit = { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ isEnabled }) };

    return requestJson<BotTrigger>(path, init);
}

async function removeTrigger(botId: string, triggerId: string): Promise<void> {
    const path = botPath(botId, `/triggers/${encodeURIComponent(triggerId)}`);
    const response = await fetch(path, { method: 'DELETE' });

    if (!response.ok) {
        const serverMessage = await readServerMessage(response);

        throw new RequestFailedError(path, response.status, serverMessage);
    }
}

function listWatches(botId: string): Promise<BotWatch[]> {
    const path = botPath(botId, '/watches');

    return requestJson<BotWatch[]>(path, {});
}

async function removeWatch(botId: string, watchId: string): Promise<void> {
    const path = botPath(botId, `/watches/${encodeURIComponent(watchId)}`);
    const response = await fetch(path, { method: 'DELETE' });

    if (!response.ok) {
        const serverMessage = await readServerMessage(response);

        throw new RequestFailedError(path, response.status, serverMessage);
    }
}

// An empty instruction removes the rule.
function setWebhookRule(botId: string, webhookId: string, provider: string, instruction: string): Promise<BotWebhook> {
    const encodedWebhookId = encodeURIComponent(webhookId);
    const encodedProvider = encodeURIComponent(provider);
    const path = botPath(botId, `/webhooks/${encodedWebhookId}/rules/${encodedProvider}`);
    const body = JSON.stringify({ instruction });

    return requestJson<BotWebhook>(path, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body });
}

function setWebhookSecret(botId: string, webhookId: string, provider: string, secret: string): Promise<BotWebhook> {
    const encodedWebhookId = encodeURIComponent(webhookId);
    const encodedProvider = encodeURIComponent(provider);
    const path = botPath(botId, `/webhooks/${encodedWebhookId}/secrets/${encodedProvider}`);
    const body = JSON.stringify({ secret });

    return requestJson<BotWebhook>(path, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body });
}

async function removeWebhook(botId: string, webhookId: string): Promise<void> {
    const path = botPath(botId, `/webhooks/${encodeURIComponent(webhookId)}`);
    const response = await fetch(path, { method: 'DELETE' });

    if (!response.ok) {
        const serverMessage = await readServerMessage(response);

        throw new RequestFailedError(path, response.status, serverMessage);
    }
}

// How much thinking a kind of work gets. A null effort is the CLI default.
type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

// The model and effort choice of each kind of work. A null choice is the default, or no helper for browsing and documents.
interface ModelSettings {
    chat: string | null;
    routines: string | null;
    browsing: string | null;
    documents: string | null;
    chatEffort: EffortLevel | null;
    routinesEffort: EffortLevel | null;
    browsingEffort: EffortLevel | null;
    documentsEffort: EffortLevel | null;
}

interface ModelSettingsResponse extends ModelSettings {
    // The aliases the server accepts. The panel offers exactly these.
    aliases: string[];
    // The effort levels the server accepts, besides the default.
    effortLevels: EffortLevel[];
}

// The owner renames a bot. The server refuses a name that is empty, too long, on two lines or taken in a channel of the bot.
function renameBot(botId: string, name: string): Promise<BotSummary> {
    const path = botPath(botId, '/name');
    const init: RequestInit = { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) };

    return requestJson<BotSummary>(path, init);
}

function searchMessages(text: string): Promise<MessageSearchHit[]> {
    const query = encodeURIComponent(text);

    return requestJson<MessageSearchHit[]>(`/api/search?q=${query}`, {});
}

function getBotMemory(botId: string): Promise<BotMemory> {
    const path = botPath(botId, '/memory');

    return requestJson<BotMemory>(path, {});
}

// The server refuses the save when the file is no longer the text the owner saw.
async function saveBotMemory(botId: string, text: string, expectedText: string): Promise<void> {
    const path = botPath(botId, '/memory');
    const init: RequestInit = { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, expectedText }) };

    await requestJson<unknown>(path, init);
}

// The owner picks the look of the mascot.
function changeBotMascot(botId: string, mascot: MascotLook): Promise<BotSummary> {
    const path = botPath(botId, '/mascot');
    const init: RequestInit = { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(mascot) };

    return requestJson<BotSummary>(path, init);
}

function getModelSettings(botId: string): Promise<ModelSettingsResponse> {
    const path = botPath(botId, '/models');

    return requestJson<ModelSettingsResponse>(path, {});
}

function saveModelSettings(botId: string, settings: ModelSettings): Promise<ModelSettings> {
    const path = botPath(botId, '/models');
    const init: RequestInit = { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(settings) };

    return requestJson<ModelSettings>(path, init);
}

// The AI provider a bot runs on. A switch takes effect from the next message.
function getBotProvider(botId: string): Promise<BotProviderSummary> {
    const path = botPath(botId, '/provider');

    return requestJson<BotProviderSummary>(path, {});
}

// What a message to the bot can start with, as /name: its skills and the commands of its CLI.
function listSlashCommands(botId: string): Promise<SlashCommandSummary[]> {
    const path = botPath(botId, '/commands');

    return requestJson<SlashCommandSummary[]>(path, {});
}

function switchBotProvider(botId: string, provider: string): Promise<BotProviderSummary> {
    const path = botPath(botId, '/provider');
    const init: RequestInit = { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider }) };

    return requestJson<BotProviderSummary>(path, init);
}

function saveProviderModel(botId: string, model: string | null, effort: string | null): Promise<BotProviderSummary> {
    const path = botPath(botId, '/provider/model');
    const init: RequestInit = { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model, effort }) };

    return requestJson<BotProviderSummary>(path, init);
}

function getWorkSettings(botId: string): Promise<WorkKindSummary[]> {
    const path = botPath(botId, '/work');

    return requestJson<WorkKindSummary[]>(path, {});
}

function saveWorkChoice(botId: string, kind: string, choice: WorkChoiceInput): Promise<WorkKindSummary[]> {
    const path = botPath(botId, `/work/${kind}`);
    const init: RequestInit = { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(choice) };

    return requestJson<WorkKindSummary[]>(path, init);
}

function savePermissionMode(botId: string, mode: PermissionMode): Promise<BotProviderSummary> {
    const path = botPath(botId, '/provider/permission-mode');
    const init: RequestInit = { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }) };

    return requestJson<BotProviderSummary>(path, init);
}

function disconnectProvider(provider: string): Promise<{ ok: boolean }> {
    return postJson(`${API_ROOT}/providers/disconnect`, { provider });
}

interface ProviderStreamHandlers {
    onSnapshot: (snapshot: ProviderStreamSnapshotEvent) => void;
    onUpdate: (update: ProviderStreamUpdateEvent) => void;
    onDone: () => void;
    onError: () => void;
}

interface ProviderUsageStreamHandlers {
    onPlan: (plan: ProviderUsageStreamPlanEvent) => void;
    onUsage: (summary: ProviderUsageSummary) => void;
    onDone: () => void;
    onError: () => void;
}

function parseSseBlock(block: string): { event: string; data: string } | undefined {
    const lines = block.split('\n');
    let eventName = 'message';
    const dataLines: string[] = [];

    lines.forEach((rawLine) => {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;

        if (line.startsWith('event:')) {
            eventName = line.slice(6)
                .trim();
        } else if (line.startsWith('data:')) {
            const payload = line.slice(5)
                .trimStart();

            dataLines.push(payload);
        }
    });

    if (dataLines.length === 0) {
        return undefined;
    }

    return { event: eventName, data: dataLines.join('\n') };
}

async function consumeSseStream(
    path: string,
    signal: AbortSignal,
    onEvent: (eventName: string, data: string) => void,
): Promise<void> {
    const response = await fetch(path, {
        headers: { Accept: 'text/event-stream' },
        cache: 'no-store',
        signal,
    });

    if (!response.ok || response.body === null) {
        throw new RequestFailedError(path, response.status);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const pump = async (): Promise<void> => {
        const chunk = await reader.read();

        if (chunk.done) {
            const trailing = `${buffer}${decoder.decode()}`
                .trim();

            if (trailing !== '') {
                const parsed = parseSseBlock(trailing);

                if (parsed !== undefined) {
                    onEvent(parsed.event, parsed.data);
                }
            }

            return;
        }

        buffer += decoder.decode(chunk.value, { stream: true });
        const normalized = buffer.replaceAll('\r\n', '\n');
        const parts = normalized.split('\n\n');

        buffer = parts.pop() ?? '';
        parts.forEach((part) => {
            const parsed = parseSseBlock(part);

            if (parsed !== undefined) {
                onEvent(parsed.event, parsed.data);
            }
        });

        await pump();
    };

    try {
        await pump();
    } finally {
        reader.releaseLock();
    }
}

// The providers of the server and which ones the owner connected. The server checks each sign-in, so this call can take a moment.
function listProviders(): Promise<ProviderChoiceSummary[]> {
    return requestJson<ProviderChoiceSummary[]>(`${API_ROOT}/providers`, {});
}

// Streams provider account statuses as each CLI check resolves, returning a cancel function.
function streamProviders(handlers: ProviderStreamHandlers): () => void {
    const controller = new AbortController();
    let didFinish = false;

    void consumeSseStream(`${API_ROOT}/providers/stream`, controller.signal, (eventName, data) => {
        if (controller.signal.aborted) {
            return;
        }

        try {
            if (eventName === 'snapshot') {
                handlers.onSnapshot(JSON.parse(data) as ProviderStreamSnapshotEvent);
            } else if (eventName === 'update') {
                handlers.onUpdate(JSON.parse(data) as ProviderStreamUpdateEvent);
            } else if (eventName === 'done') {
                didFinish = true;
                handlers.onDone();
            } else if (eventName === 'error') {
                didFinish = true;
                handlers.onError();
            }
        } catch {
            // Ignore malformed chunks and let the stream finish or fail cleanly.
        }
    })
        .then(() => {
            if (!controller.signal.aborted && !didFinish) {
                handlers.onDone();
            }
        })
        .catch(() => {
            if (!controller.signal.aborted && !didFinish) {
                handlers.onError();
            }
        });

    return () => {
        controller.abort();
    };
}

// The plan usage of the connected providers. The server asks each CLI, so this call can take several seconds.
function getProviderUsage(): Promise<ProviderUsageSummary[]> {
    return requestJson<ProviderUsageSummary[]>(`${API_ROOT}/providers/usage`, {});
}

// Streams each connected provider's plan usage as soon as its CLI answers, prioritizing the active provider.
function streamProviderUsage(
    handlers: ProviderUsageStreamHandlers,
    priorityProvider?: string,
    options?: { refresh?: boolean },
): () => void {
    const controller = new AbortController();
    const params = new URLSearchParams();

    if (priorityProvider !== undefined && priorityProvider !== '') {
        params.set('priority', priorityProvider);
    }

    if (options?.refresh === true) {
        params.set('refresh', '1');
    }

    const queryText = params.toString();
    const query = queryText === '' ? '' : `?${queryText}`;
    let didFinish = false;

    void consumeSseStream(`${API_ROOT}/providers/usage/stream${query}`, controller.signal, (eventName, data) => {
        if (controller.signal.aborted) {
            return;
        }

        try {
            if (eventName === 'plan') {
                handlers.onPlan(JSON.parse(data) as ProviderUsageStreamPlanEvent);
            } else if (eventName === 'usage') {
                handlers.onUsage(JSON.parse(data) as ProviderUsageSummary);
            } else if (eventName === 'done') {
                didFinish = true;
                handlers.onDone();
            } else if (eventName === 'error') {
                didFinish = true;
                handlers.onError();
            }
        } catch {
            // Ignore malformed chunks and let the stream finish or fail cleanly.
        }
    })
        .then(() => {
            if (!controller.signal.aborted && !didFinish) {
                handlers.onDone();
            }
        })
        .catch(() => {
            if (!controller.signal.aborted && !didFinish) {
                handlers.onError();
            }
        });

    return () => {
        controller.abort();
    };
}

// The plan usage of the provider a bot runs on now.
function getBotUsage(botId: string): Promise<ProviderUsageSummary> {
    return requestJson<ProviderUsageSummary>(`${API_ROOT}/bots/${encodeURIComponent(botId)}/usage`, {});
}

interface ProviderConnectOptions {
    accountLabel?: string | undefined;
    addAccount?: boolean | undefined;
}

// Starts connecting a provider in the setup chat. The answer names the bot whose chat holds the sign-in.
function startProviderConnect(provider: string, options?: ProviderConnectOptions): Promise<ProviderConnectResponse> {
    const payload = options === undefined
        ? { provider }
        : {
                provider,
                ...(options.accountLabel === undefined ? {} : { accountLabel: options.accountLabel }),
                ...(options.addAccount === true ? { addAccount: true } : {}),
            };

    return postJson<ProviderConnectResponse>(`${API_ROOT}/providers/connect`, payload);
}

// Renames a connected provider account label.
function renameProviderAccount(accountId: string, label: string): Promise<ProviderChoiceSummary> {
    const path = `${API_ROOT}/providers/accounts/${encodeURIComponent(accountId)}`;
    const init: RequestInit = { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ label }) };

    return requestJson<ProviderChoiceSummary>(path, init);
}

interface LimitBound {
    min: number;
    max: number;
    isWhole: boolean;
}

interface LimitsResponse extends TurnLimits {
    // The range of each limit kind. The panel builds its inputs from it.
    bounds: Record<'minutes' | 'usd' | 'steps', LimitBound>;
}

function getLimits(botId: string): Promise<LimitsResponse> {
    const path = botPath(botId, '/limits');

    return requestJson<LimitsResponse>(path, {});
}

function saveLimits(botId: string, limits: TurnLimits): Promise<TurnLimits> {
    const path = botPath(botId, '/limits');
    const init: RequestInit = { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(limits) };

    return requestJson<TurnLimits>(path, init);
}

const STREAM_RETRY_MS = 3000;

// A phone that turns its screen off or leaves the app can keep a dead stream that still looks open, and a stream
// that gets an error page while a hibernated bot wakes up is closed by the browser for good. So the stream opens
// again whenever the page is shown or the network comes back, and again a moment after the browser gave up on it.
function openEventStream(path: string, onEvent: (event: ChatEvent) => void, onOpen: () => void): () => void {
    const stream: { source: EventSource | undefined; retry: number | undefined } = { source: undefined, retry: undefined };

    const connect = (): void => {
        window.clearTimeout(stream.retry);
        stream.source?.close();

        const eventSource = new EventSource(path);

        stream.source = eventSource;
        eventSource.addEventListener('open', () => {
            onOpen();
        });
        eventSource.addEventListener('message', (messageEvent: MessageEvent<string>) => {
            const parsedEvent = JSON.parse(messageEvent.data) as ChatEvent;

            onEvent(parsedEvent);
        });
        eventSource.addEventListener('error', () => {
            if (eventSource.readyState === EventSource.CLOSED) {
                stream.retry = window.setTimeout(connect, STREAM_RETRY_MS);
            }
        });
    };
    const connectWhenShown = (): void => {
        if (document.visibilityState === 'visible') {
            connect();
        }
    };
    const connectWhenRestored = (event: PageTransitionEvent): void => {
        if (event.persisted) {
            connect();
        }
    };

    connect();
    document.addEventListener('visibilitychange', connectWhenShown);
    window.addEventListener('pageshow', connectWhenRestored);
    window.addEventListener('online', connect);

    return () => {
        document.removeEventListener('visibilitychange', connectWhenShown);
        window.removeEventListener('pageshow', connectWhenRestored);
        window.removeEventListener('online', connect);
        window.clearTimeout(stream.retry);
        stream.source?.close();
    };
}

// onOpen runs on the first connection and on every reconnect. Events missed while
// the stream was down are lost, so the caller reloads the conversation there.
function subscribeToEvents(botId: string, onEvent: (event: ChatEvent) => void, onOpen: () => void): () => void {
    const path = botPath(botId, '/events');

    return openEventStream(path, onEvent, onOpen);
}

// The messages of every bot in one stream. The caller reloads the bot list on open, since events missed while it was down are lost.
function subscribeToAllBotEvents(onEvent: (event: ChatEvent) => void, onOpen: () => void): () => void {
    return openEventStream(`${API_ROOT}/events`, onEvent, onOpen);
}

// The remote MCP servers the owner connected. The list never holds a token.
function listConnectedApps(): Promise<ConnectedAppSummary[]> {
    return requestJson<ConnectedAppSummary[]>('/api/apps', {});
}

interface AppAccountOptions {
    catalogName?: string | undefined;
    accountLabel?: string | undefined;
}

// Asks where the server's own sign-in page is. The answer is an address to open, or that the server has none.
function startAppSignIn(botId: string, name: string, url: string, account?: AppAccountOptions): Promise<AppSignInStart> {
    const path = `${API_ROOT}/apps/oauth/start`;
    const payload = account === undefined
        ? { botId, name, url }
        : {
                botId,
                name,
                url,
                ...(account.catalogName === undefined ? {} : { catalogName: account.catalogName }),
                ...(account.accountLabel === undefined ? {} : { accountLabel: account.accountLabel }),
            };

    return postJson<AppSignInStart>(path, payload);
}

// Whether the owner saved a Bitwarden account for this bot, and for which server. No secret is sent back.
function getBitwardenStatus(botId: string): Promise<BitwardenStatus> {
    const path = `${API_ROOT}/apps/bitwarden/account?bot=${encodeURIComponent(botId)}`;

    return requestJson<BitwardenStatus>(path, {});
}

interface BitwardenAccountFields {
    serverUrl: string;
    clientId: string;
    clientSecret: string;
    masterPassword: string;
}

function saveBitwardenAccount(botId: string, fields: BitwardenAccountFields): Promise<BitwardenStatus> {
    const path = `${API_ROOT}/apps/bitwarden/account`;
    const init: RequestInit = { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ botId, ...fields }) };

    return requestJson<BitwardenStatus>(path, init);
}

async function forgetBitwardenAccount(botId: string): Promise<void> {
    const path = `${API_ROOT}/apps/bitwarden/account?bot=${encodeURIComponent(botId)}`;
    const response = await fetch(path, { method: 'DELETE' });

    if (!response.ok) {
        const serverMessage = await readServerMessage(response);

        throw new RequestFailedError(path, response.status, serverMessage);
    }
}

// Signs in, unlocks and syncs on the server. The answer is ok, or one plain sentence.
function testBitwardenAccount(botId: string): Promise<BitwardenTestResult> {
    const path = `${API_ROOT}/apps/bitwarden/test`;

    return postJson<BitwardenTestResult>(path, { botId });
}

function githubTokenPath(botId: string): string {
    return `${API_ROOT}/apps/github/token?bot=${encodeURIComponent(botId)}`;
}

function getGithubTokenStatus(botId: string): Promise<GithubTokenStatus> {
    const path = githubTokenPath(botId);

    return requestJson<GithubTokenStatus>(path, {});
}

async function changeGithubToken(botId: string, method: 'POST' | 'DELETE'): Promise<void> {
    const path = githubTokenPath(botId);
    const response = await fetch(path, { method });

    if (!response.ok) {
        const serverMessage = await readServerMessage(response);

        throw new RequestFailedError(path, response.status, serverMessage);
    }
}

// Puts the secure form for a token in the chat of the bot.
function requestGithubToken(botId: string): Promise<void> {
    return changeGithubToken(botId, 'POST');
}

function forgetGithubToken(botId: string): Promise<void> {
    return changeGithubToken(botId, 'DELETE');
}

function startAppConnection(botId: string, name: string, url: string, account?: AppAccountOptions): Promise<ChatMessage> {
    const path = `${API_ROOT}/apps/connect`;
    const payload = account === undefined
        ? { botId, name, url }
        : {
                botId,
                name,
                url,
                ...(account.catalogName === undefined ? {} : { catalogName: account.catalogName }),
                ...(account.accountLabel === undefined ? {} : { accountLabel: account.accountLabel }),
            };

    return postJson<ChatMessage>(path, payload);
}

// Renames the account label of a connected app. Pass null to clear the label.
function renameConnectedApp(appId: string, accountLabel: string | null): Promise<ConnectedAppSummary> {
    const path = `${API_ROOT}/apps/${encodeURIComponent(appId)}`;
    const init: RequestInit = { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accountLabel }) };

    return requestJson<ConnectedAppSummary>(path, init);
}

async function removeConnectedApp(appId: string): Promise<void> {
    const path = `/api/apps/${encodeURIComponent(appId)}`;
    const response = await fetch(path, { method: 'DELETE' });

    if (!response.ok) {
        const serverMessage = await readServerMessage(response);

        throw new RequestFailedError(path, response.status, serverMessage);
    }
}

// The public key of the server. The browser passes it to its push service when it subscribes.
function getPushKey(): Promise<PushKeyResponse> {
    return requestJson<PushKeyResponse>(`${API_ROOT}/push/key`, {});
}

// Saves the subscription of this browser. A refusal carries the server's reason, such as an unknown push service.
async function savePushSubscription(subscription: PushSubscriptionInput): Promise<void> {
    const path = `${API_ROOT}/push/subscriptions`;
    const init: RequestInit = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(subscription) };
    const response = await fetch(path, init);

    if (!response.ok) {
        const serverMessage = await readServerMessage(response);

        throw new RequestFailedError(path, response.status, serverMessage);
    }
}
// Removes the subscription of this browser. The server answers the same for one it does not know.
async function removePushSubscription(endpoint: string): Promise<void> {
    const path = `${API_ROOT}/push/subscriptions`;
    const body: PushUnsubscribeInput = { endpoint };
    const init: RequestInit = { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
    const response = await fetch(path, init);

    if (!response.ok) {
        const serverMessage = await readServerMessage(response);

        throw new RequestFailedError(path, response.status, serverMessage);
    }
}
// What the bots did, newest first. A bot id leaves only that bot's actions, and a decision only the calls with that outcome.
function listActionLog(botId?: string, decision?: string): Promise<ActionLogRecord[]> {
    const params = new URLSearchParams();

    if (botId !== undefined) {
        params.set('botId', botId);
    }

    if (decision !== undefined) {
        params.set('decision', decision);
    }

    const query = params.size === 0 ? '' : `?${params.toString()}`;

    return requestJson<ActionLogRecord[]>(`${API_ROOT}/action-log${query}`, {});
}

// Local and optional Google Drive backups of ai-memory.
function getMemoryBackups(includeDrive = false): Promise<MemoryBackupOverview> {
    const suffix = includeDrive ? '?includeDrive=1' : '';

    return requestJson<MemoryBackupOverview>(`${API_ROOT}/memory/backups${suffix}`, {});
}

function createMemoryBackup(): Promise<MemoryBackupResult> {
    return postJson<MemoryBackupResult>(`${API_ROOT}/memory/backups`, {});
}

function restoreLocalMemoryBackup(fileName: string): Promise<MemoryRestoreResult> {
    return postJson<MemoryRestoreResult>(`${API_ROOT}/memory/backups/restore`, { source: 'local', fileName });
}

function restoreDriveMemoryBackup(fileId: string): Promise<MemoryRestoreResult> {
    return postJson<MemoryRestoreResult>(`${API_ROOT}/memory/backups/restore`, { source: 'drive', fileId });
}

// Long-term memory capture settings, owner profile blocklist and report-only health checks.
function getMemorySettings(): Promise<MemorySettingsOverview> {
    return requestJson<MemorySettingsOverview>(`${API_ROOT}/memory/settings`, {});
}

function updateMemorySettings(payload: UpdateMemorySettingsRequest): Promise<MemorySettingsOverview> {
    const body = JSON.stringify(payload);
    const init: RequestInit = { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body };

    return requestJson<MemorySettingsOverview>(`${API_ROOT}/memory/settings`, init);
}

function saveMemoryProfileDoNotRecord(rules: string[]): Promise<MemoryProfileOverview> {
    const body = JSON.stringify({ rules });
    const init: RequestInit = { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body };

    return requestJson<MemoryProfileOverview>(`${API_ROOT}/memory/profile/do-not-record`, init);
}

function deleteMemoryProfileEntry(path: string): Promise<MemoryProfileOverview> {
    const body = JSON.stringify({ path });
    const init: RequestInit = { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body };

    return requestJson<MemoryProfileOverview>(`${API_ROOT}/memory/profile/entries`, init);
}

function runMemoryMaintenance(): Promise<MemoryMaintenanceReport> {
    return postJson<MemoryMaintenanceReport>(`${API_ROOT}/memory/maintenance/run`, {});
}

export type { AppAccountOptions, EffortLevel, LimitBound, LimitsResponse, MessagePageRequest, ModelSettings, ModelSettingsResponse, NewRuleRequest, ProviderConnectOptions, WorkChoiceInput };
export {
    listActionLog,
    getMemoryBackups,
    createMemoryBackup,
    restoreLocalMemoryBackup,
    restoreDriveMemoryBackup,
    getMemorySettings,
    updateMemorySettings,
    saveMemoryProfileDoNotRecord,
    deleteMemoryProfileEntry,
    runMemoryMaintenance,
    RequestFailedError,
    listConnectedApps,
    getBitwardenStatus,
    saveBitwardenAccount,
    forgetBitwardenAccount,
    testBitwardenAccount,
    getGithubTokenStatus,
    requestGithubToken,
    forgetGithubToken,
    startAppConnection,
    startAppSignIn,
    renameConnectedApp,
    removeConnectedApp,
    createBot,
    createThread,
    deleteBot,
    deleteThread,
    listThreads,
    listBots,
    getBotMemory,
    saveBotMemory,
    searchMessages,
    listChannels,
    getChannel,
    createChannel,
    updateChannel,
    deleteChannel,
    postChannelMessage,
    stopChannel,
    listMessages,
    sendMessage,
    stopTask,
    stopTurn,
    submitChoice,
    submitCode,
    submitSecret,
    subscribeToEvents,
    subscribeToAllBotEvents,
    transcribeVoice,
    getVoiceCallConfig,
    saveVoiceCallKey,
    deleteVoiceCallKey,
    updateVoiceCallSettings,
    uploadAttachments,
    listUploads,
    removeUpload,
    getScreenHolder,
    getScreenView,
    takeScreen,
    releaseScreen,
    listRules,
    addRule,
    removeRule,
    listRoutines,
    removeRoutine,
    setRoutineWork,
    listWebhooks,
    createWebhook,
    removeWebhook,
    setWebhookRule,
    setWebhookSecret,
    listTriggers,
    setTriggerEnabled,
    removeTrigger,
    listWatches,
    removeWatch,
    getBotProvider,
    listSlashCommands,
    getModelSettings,
    getBotUsage,
    getProviderUsage,
    streamProviderUsage,
    listProviders,
    streamProviders,
    disconnectProvider,
    renameProviderAccount,
    startProviderConnect,
    switchBotProvider,
    getWorkSettings,
    saveWorkChoice,
    savePermissionMode,
    saveProviderModel,
    renameBot,
    changeBotMascot,
    saveModelSettings,
    getLimits,
    saveLimits,
    getPushKey,
    savePushSubscription,
    removePushSubscription,
};
