import { WebSocket } from 'ws';

import {
    VOICE_CALL_MODEL,
    findVoiceCallLanguageLabel,
} from '../../shared/voiceCallTypes.ts';
import type {
    VoiceCallBotActivityState,
    VoiceCallErrorCode,
    VoiceCallLanguageCode,
    VoiceCallReconnectReason,
    VoiceCallServerMessage,
    VoiceCallVoiceId,
} from '../../shared/voiceCallTypes.ts';
import type { VoiceCallBotBridge, VoiceCallBotIdentity, VoiceCallBotResult } from './VoiceCallBotBridge.ts';

const GEMINI_LIVE_WS_URL = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const INPUT_AUDIO_MIME_TYPE = 'audio/pcm;rate=16000';
const MAX_IN_CALL_TURNS = 12;
const MAX_QUEUED_AUDIO_FRAMES = 40;
const SETUP_TIMEOUT_MS = 15_000;

interface CallTranscriptTurn {
    role: 'user' | 'model';
    text: string;
}

interface GeminiUpstreamSocket {
    readonly readyState: number;
    send: (data: string) => void;
    close: (code?: number, reason?: string) => void;
    on: {
        (event: 'open', listener: () => void): void;
        (event: 'message', listener: (data: Buffer | string) => void): void;
        (event: 'close', listener: (code: number, reason: Buffer) => void): void;
        (event: 'error', listener: (error: Error) => void): void;
    };
}

type UpstreamSocketFactory = (url: string) => GeminiUpstreamSocket;

interface GeminiLiveSessionOptions {
    apiKey: string;
    model?: string | undefined;
    bot: VoiceCallBotIdentity;
    actingName?: string | undefined;
    voice: VoiceCallVoiceId;
    language: VoiceCallLanguageCode;
    botBridge: Pick<VoiceCallBotBridge, 'askBot' | 'checkBotStatus'>;
    onMessage: (message: VoiceCallServerMessage) => void;
    onAudio: (pcm24kChunk: Buffer) => void;
    onClosed: (reason?: string) => void;
    upstreamBaseUrl?: string | undefined;
    createUpstreamSocket?: UpstreamSocketFactory | undefined;
    setupTimeoutMs?: number | undefined;
}

interface ParsedFunctionCall {
    id: string;
    name: string;
    args: Record<string, unknown>;
}

const WS_OPEN_STATE = 1;

const LIVE_TOOL_DECLARATIONS = [
    {
        name: 'ask_bot',
        description: 'Look up your own memory, past chats, workspace files, connected apps, email, calendar, browser, routines or run any tool action for the user. Always use this whenever the user asks about personal context, memory, past conversations, files, or wants an action performed.',
        parameters: {
            type: 'OBJECT',
            properties: {
                request: {
                    type: 'STRING',
                    description: 'The user\'s request or question to execute, written clearly in the user\'s language.',
                },
            },
            required: ['request'],
        },
    },
    {
        name: 'check_bot_status',
        description: 'Check the status of a task you are currently running in the chat or whether an approval card is still waiting.',
        parameters: {
            type: 'OBJECT',
            properties: {},
        },
    },
];

function buildVoiceSystemInstruction(bot: VoiceCallBotIdentity, language: VoiceCallLanguageCode): string {
    const languageLine = language === 'auto'
        ? 'Speak in the same language the user uses. Switch naturally if the user switches languages.'
        : `Always speak in ${findVoiceCallLanguageLabel(language)} (${language}), unless the user explicitly asks you to switch languages.`;

    return [
        `You are "${bot.botName}" (${bot.botTitle}), the user's CloudBot assistant, speaking with them on a live voice call.`,
        `Always speak in first person as ${bot.botName}. Never refer to yourself as a separate voice interface, assistant bridge, or third party, and never say you are checking with or asking the bot or CloudBot.`,
        'Keep replies concise, warm, and natural for spoken conversation. Avoid markdown symbols, bullet lists, or reading raw URLs aloud.',
        languageLine,
        'To access your memory, past conversations, workspace files, connected apps, email, schedules, or to carry out any task or action, call your internal ask_bot tool with the user\'s request. Never invent or guess personal facts without checking first.',
        'Before calling ask_bot for a task that may take a moment, speak naturally in first person, such as letting the user know you will check that or get right on it.',
        'If ask_bot returns status "approval_required", clearly tell the user in first person that you sent an approval card to the chat screen and need them to tap Approve or Deny there. Security approvals can never be granted by voice.',
    ].join(' ');
}

function buildSetupPayload(options: {
    model: string;
    bot: VoiceCallBotIdentity;
    voice: VoiceCallVoiceId;
    language: VoiceCallLanguageCode;
    resumptionHandle: string | undefined;
}): Record<string, unknown> {
    const modelPath = options.model.startsWith('models/') ? options.model : `models/${options.model}`;
    const instructionText = buildVoiceSystemInstruction(options.bot, options.language);

    return {
        setup: {
            model: modelPath,
            generationConfig: {
                responseModalities: ['AUDIO'],
                speechConfig: {
                    voiceConfig: {
                        prebuiltVoiceConfig: {
                            voiceName: options.voice,
                        },
                    },
                },
            },
            systemInstruction: {
                parts: [{ text: instructionText }],
            },
            tools: [{ functionDeclarations: LIVE_TOOL_DECLARATIONS }],
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            sessionResumption: options.resumptionHandle === undefined
                ? {}
                : { handle: options.resumptionHandle },
        },
    };
}

function buildContextReplayPayload(turns: readonly CallTranscriptTurn[]): Record<string, unknown> {
    return {
        clientContent: {
            turns: turns.map(turn => ({
                role: turn.role,
                parts: [{ text: turn.text }],
            })),
            turnComplete: false,
        },
    };
}

function defaultUpstreamSocketFactory(url: string): GeminiUpstreamSocket {
    return new WebSocket(url);
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? value as Record<string, unknown>
        : undefined;
}

function parseFunctionCalls(rawToolCall: unknown): ParsedFunctionCall[] {
    const container = readRecord(rawToolCall);
    const rawCalls = container?.functionCalls;

    if (!Array.isArray(rawCalls)) {
        return [];
    }

    return rawCalls.map((entry): ParsedFunctionCall | undefined => {
        const record = readRecord(entry);
        const id = record?.id;
        const name = record?.name;
        const args = readRecord(record?.args) ?? {};

        if (typeof id !== 'string' || typeof name !== 'string') {
            return undefined;
        }

        return { id, name, args };
    })
        .filter((call): call is ParsedFunctionCall => call !== undefined);
}

function isApiKeyErrorReason(reasonText: string): boolean {
    const lowered = reasonText.toLowerCase();

    return lowered.includes('api key')
        || lowered.includes('api_key')
        || lowered.includes('permission')
        || lowered.includes('unauthenticated');
}

function classifyCloseError(code: number, reasonText: string): { code: VoiceCallErrorCode; message: string; recoverable: boolean } {
    const lowered = reasonText.toLowerCase();

    if (isApiKeyErrorReason(reasonText)) {
        return {
            code: 'invalidKey',
            message: 'Google rejected the Gemini API key. Check your key in Voice call settings.',
            recoverable: false,
        };
    }

    if (lowered.includes('inactivity') || lowered.includes('idle')) {
        return {
            code: 'upstreamError',
            message: 'The voice call ended after a period of silence.',
            recoverable: true,
        };
    }

    if (lowered.includes('quota') || lowered.includes('resource_exhausted') || lowered.includes('rate limit') || lowered.includes('429')) {
        return {
            code: 'rateLimit',
            message: 'Gemini Live free-tier rate limit reached. Wait a minute and try again.',
            recoverable: true,
        };
    }

    if (code === 1008 && reasonText.trim() === '') {
        return {
            code: 'upstreamError',
            message: 'Gemini Live closed the session. Check your API key or try reconnecting.',
            recoverable: true,
        };
    }

    return {
        code: 'upstreamError',
        message: 'The Gemini Live connection closed unexpectedly.',
        recoverable: true,
    };
}

function appendTranscriptSegment(current: string, chunk: string): string {
    if (chunk === '') {
        return current;
    }

    if (current === '') {
        return chunk;
    }

    // Some Live API updates send cumulative text while others send incremental deltas.
    if (chunk.startsWith(current)) {
        return chunk;
    }

    return `${current}${chunk}`;
}

// Manages the server-side upstream WebSocket connection to Gemini Live for one active voice call.
// Keeps the API key strictly inside the server and handles seamless voice/language switching.
class GeminiLiveSession {
    private readonly apiKey: string;
    private readonly model: string;
    private readonly bot: VoiceCallBotIdentity;
    private readonly actingName: string | undefined;
    private readonly botBridge: Pick<VoiceCallBotBridge, 'askBot' | 'checkBotStatus'>;
    private readonly onMessage: (message: VoiceCallServerMessage) => void;
    private readonly onAudio: (pcm24kChunk: Buffer) => void;
    private readonly onClosed: (reason?: string) => void;
    private readonly upstreamBaseUrl: string;
    private readonly createUpstreamSocket: UpstreamSocketFactory;
    private readonly setupTimeoutMs: number;

    private voice: VoiceCallVoiceId;
    private language: VoiceCallLanguageCode;
    private socket: GeminiUpstreamSocket | undefined;
    private isReady = false;
    private isClosed = false;
    private connectionGeneration = 0;
    private setupTimer: ReturnType<typeof setTimeout> | undefined;
    private resumptionHandle: string | undefined;
    private queuedAudio: Buffer[] = [];
    private pendingUserTranscript = '';
    private pendingAssistantTranscript = '';
    private readonly inCallTurns: CallTranscriptTurn[] = [];
    private readonly activeToolCalls = new Map<string, AbortController>();
    private pendingToolResponses: string[] = [];
    private sessionEpoch = 0;

    constructor(options: GeminiLiveSessionOptions) {
        this.apiKey = options.apiKey;
        this.model = options.model ?? VOICE_CALL_MODEL;
        this.bot = options.bot;
        this.actingName = options.actingName;
        this.voice = options.voice;
        this.language = options.language;
        this.botBridge = options.botBridge;
        this.onMessage = options.onMessage;
        this.onAudio = options.onAudio;
        this.onClosed = options.onClosed;
        this.upstreamBaseUrl = options.upstreamBaseUrl ?? GEMINI_LIVE_WS_URL;
        this.createUpstreamSocket = options.createUpstreamSocket ?? defaultUpstreamSocketFactory;
        this.setupTimeoutMs = options.setupTimeoutMs ?? SETUP_TIMEOUT_MS;
    }

    start(): void {
        if (this.isClosed) {
            return;
        }

        this.openConnection(false);
    }

    sendAudioChunk(pcm16kChunk: Buffer): void {
        if (this.isClosed || pcm16kChunk.length === 0) {
            return;
        }

        if (!this.isReady || this.socket === undefined || this.socket.readyState !== WS_OPEN_STATE) {
            if (this.queuedAudio.length >= MAX_QUEUED_AUDIO_FRAMES) {
                this.queuedAudio.shift();
            }

            this.queuedAudio.push(pcm16kChunk);

            return;
        }

        this.forwardAudioChunk(this.socket, pcm16kChunk);
    }

    // Gemini Live fixes speechConfig during setup, so voice and language changes reconnect cleanly
    // while preserving the in-call conversation via sessionResumption or in-call transcript replay.
    updateConfig(changes: { voice?: VoiceCallVoiceId | undefined; language?: VoiceCallLanguageCode | undefined }): void {
        if (this.isClosed) {
            return;
        }

        const nextVoice = changes.voice ?? this.voice;
        const nextLanguage = changes.language ?? this.language;
        const didVoiceChange = nextVoice !== this.voice;
        const didLanguageChange = nextLanguage !== this.language;

        if (!didVoiceChange && !didLanguageChange) {
            return;
        }

        this.voice = nextVoice;
        this.language = nextLanguage;
        this.flushPendingTranscripts();

        const reason: VoiceCallReconnectReason = didVoiceChange ? 'voiceChange' : 'languageChange';

        this.onMessage({ type: 'interrupted' });
        this.onMessage({ type: 'reconnecting', reason, voice: this.voice, language: this.language });
        this.openConnection(this.resumptionHandle !== undefined);
    }

    close(reason?: string): void {
        if (this.isClosed) {
            return;
        }

        this.isClosed = true;
        this.isReady = false;
        this.clearSetupTimer();
        this.queuedAudio = [];
        this.pendingToolResponses = [];
        this.cancelAllToolCalls();

        const currentSocket = this.socket;

        this.socket = undefined;
        currentSocket?.close(1000, 'Call ended');
        this.onClosed(reason);
    }

    private clearSetupTimer(): void {
        if (this.setupTimer !== undefined) {
            clearTimeout(this.setupTimer);
            this.setupTimer = undefined;
        }
    }

    private cancelAllToolCalls(): void {
        const hadActive = this.activeToolCalls.size > 0;

        this.activeToolCalls.forEach((controller) => {
            controller.abort();
        });
        this.activeToolCalls.clear();

        if (hadActive && !this.isClosed) {
            this.emitBotActivity('idle');
        }
    }

    private openConnection(useResumptionHandle: boolean): void {
        this.connectionGeneration += 1;
        const generation = this.connectionGeneration;

        this.isReady = false;
        this.clearSetupTimer();

        if (!useResumptionHandle) {
            // A fresh session has no knowledge of earlier tool call IDs, so discard stale tool waits.
            this.sessionEpoch += 1;
            this.pendingToolResponses = [];
            this.cancelAllToolCalls();
        }

        const previousSocket = this.socket;

        this.socket = undefined;
        previousSocket?.close(1000, 'Reconnecting');

        const separator = this.upstreamBaseUrl.includes('?') ? '&' : '?';
        const encodedKey = encodeURIComponent(this.apiKey);
        const upstreamUrl = `${this.upstreamBaseUrl}${separator}key=${encodedKey}`;
        const handleToUse = useResumptionHandle ? this.resumptionHandle : undefined;
        const shouldReplayTurns = !useResumptionHandle && this.inCallTurns.length > 0;
        let hasAttemptedFallback = false;

        let upstream: GeminiUpstreamSocket;

        try {
            upstream = this.createUpstreamSocket(upstreamUrl);
        } catch {
            this.failConnection('upstreamError', 'Could not connect to Gemini Live.', true);

            return;
        }

        this.socket = upstream;
        this.setupTimer = setTimeout(() => {
            if (this.isClosed || generation !== this.connectionGeneration || this.isReady) {
                return;
            }

            if (handleToUse !== undefined && !hasAttemptedFallback) {
                hasAttemptedFallback = true;
                this.resumptionHandle = undefined;
                this.openConnection(false);

                return;
            }

            this.failConnection('upstreamError', 'Gemini Live did not respond in time. Try again.', true);
        }, this.setupTimeoutMs);

        upstream.on('open', () => {
            if (this.isClosed || generation !== this.connectionGeneration) {
                upstream.close(1000, 'Superseded');

                return;
            }

            const setupPayload = buildSetupPayload({
                model: this.model,
                bot: this.bot,
                voice: this.voice,
                language: this.language,
                resumptionHandle: handleToUse,
            });
            const serialized = JSON.stringify(setupPayload);

            upstream.send(serialized);
        });

        upstream.on('message', (rawData) => {
            if (this.isClosed || generation !== this.connectionGeneration) {
                return;
            }

            this.handleUpstreamMessage(upstream, rawData, shouldReplayTurns);
        });

        upstream.on('error', () => {
            if (this.isClosed || generation !== this.connectionGeneration) {
                return;
            }

            // Never expose raw WebSocket error objects because they can carry the upstream URL.
            if (!this.isReady && handleToUse !== undefined && !hasAttemptedFallback) {
                hasAttemptedFallback = true;
                this.resumptionHandle = undefined;
                this.openConnection(false);
            }
        });

        upstream.on('close', (code, rawReason) => {
            if (this.isClosed || generation !== this.connectionGeneration) {
                return;
            }

            this.clearSetupTimer();

            const wasReady = this.isReady;

            this.isReady = false;

            const reasonText = rawReason.toString('utf8');

            // If Gemini rejected a resumed session before setupComplete (for example 1007 config change or 1008
            // expired/conflicting handle), retry cleanly without the resumption handle and replay this call's turns.
            if (!wasReady && handleToUse !== undefined && !hasAttemptedFallback && !isApiKeyErrorReason(reasonText)) {
                hasAttemptedFallback = true;
                this.resumptionHandle = undefined;
                this.openConnection(false);

                return;
            }

            const classified = classifyCloseError(code, reasonText);

            this.failConnection(classified.code, classified.message, classified.recoverable);
        });
    }

    private failConnection(code: VoiceCallErrorCode, message: string, recoverable: boolean): void {
        if (this.isClosed) {
            return;
        }

        this.onMessage({ type: 'error', code, message, recoverable });
        this.close(message);
    }

    private handleUpstreamMessage(
        upstream: GeminiUpstreamSocket,
        rawData: Buffer | string,
        shouldReplayTurns: boolean,
    ): void {
        const text = typeof rawData === 'string' ? rawData : rawData.toString('utf8');
        let parsed: unknown;

        try {
            parsed = JSON.parse(text);
        } catch {
            return;
        }

        const payload = readRecord(parsed);

        if (payload === undefined) {
            return;
        }

        if (Object.hasOwn(payload, 'setupComplete')) {
            this.clearSetupTimer();
            this.isReady = true;

            if (shouldReplayTurns && this.inCallTurns.length > 0) {
                const replayPayload = buildContextReplayPayload(this.inCallTurns);
                const serializedReplay = JSON.stringify(replayPayload);

                upstream.send(serializedReplay);
            }

            const pendingFrames = this.queuedAudio;

            this.queuedAudio = [];
            pendingFrames.forEach((frame) => {
                this.forwardAudioChunk(upstream, frame);
            });

            const queuedResponses = this.pendingToolResponses;

            this.pendingToolResponses = [];
            queuedResponses.forEach((serializedResponse) => {
                upstream.send(serializedResponse);
            });

            this.onMessage({
                type: 'ready',
                voice: this.voice,
                language: this.language,
                botName: this.bot.botName,
            });

            return;
        }

        const resumptionUpdate = readRecord(payload.sessionResumptionUpdate);

        if (resumptionUpdate !== undefined) {
            const newHandle = resumptionUpdate.newHandle;
            const isResumable = resumptionUpdate.resumable !== false;

            if (isResumable && typeof newHandle === 'string' && newHandle !== '') {
                this.resumptionHandle = newHandle;
            }
        }

        if (Object.hasOwn(payload, 'goAway')) {
            // Reconnect seamlessly before the 10-minute session window closes.
            this.flushPendingTranscripts();
            this.onMessage({
                type: 'reconnecting',
                reason: 'sessionRefresh',
                voice: this.voice,
                language: this.language,
            });
            this.openConnection(this.resumptionHandle !== undefined);

            return;
        }

        const toolCallCancellation = readRecord(payload.toolCallCancellation);

        if (toolCallCancellation !== undefined && Array.isArray(toolCallCancellation.ids)) {
            const cancelledIds = toolCallCancellation.ids.filter(
                (entry): entry is string => typeof entry === 'string' && this.activeToolCalls.has(entry),
            );

            cancelledIds.forEach((id) => {
                const controller = this.activeToolCalls.get(id);

                controller?.abort();
                this.activeToolCalls.delete(id);
            });

            if (cancelledIds.length > 0 && this.activeToolCalls.size === 0) {
                this.emitBotActivity('idle');
            }
        }

        if (Object.hasOwn(payload, 'toolCall')) {
            const calls = parseFunctionCalls(payload.toolCall);

            calls.forEach((call) => {
                void this.runToolCall(call);
            });
        }

        const serverContent = readRecord(payload.serverContent);

        if (serverContent !== undefined) {
            this.handleServerContent(serverContent);
        }
    }

    private handleServerContent(serverContent: Record<string, unknown>): void {
        if (serverContent.interrupted === true) {
            this.flushPendingTranscripts();
            this.onMessage({ type: 'interrupted' });
        }

        const inputTranscription = readRecord(serverContent.inputTranscription);

        if (typeof inputTranscription?.text === 'string' && inputTranscription.text !== '') {
            this.pendingUserTranscript = appendTranscriptSegment(this.pendingUserTranscript, inputTranscription.text);
            this.onMessage({
                type: 'transcript',
                speaker: 'user',
                text: this.pendingUserTranscript,
                isFinal: false,
            });
        }

        const outputTranscription = readRecord(serverContent.outputTranscription);

        if (typeof outputTranscription?.text === 'string' && outputTranscription.text !== '') {
            // Finalize the user's spoken turn as soon as the model starts answering so captions stay ordered.
            if (this.pendingUserTranscript.trim() !== '') {
                const finalizedUser = this.pendingUserTranscript.trim();

                this.pendingUserTranscript = '';
                this.recordTurn('user', finalizedUser);
                this.onMessage({ type: 'transcript', speaker: 'user', text: finalizedUser, isFinal: true });
            }

            this.pendingAssistantTranscript = appendTranscriptSegment(this.pendingAssistantTranscript, outputTranscription.text);
            this.onMessage({
                type: 'transcript',
                speaker: 'assistant',
                text: this.pendingAssistantTranscript,
                isFinal: false,
            });
        }

        const modelTurn = readRecord(serverContent.modelTurn);
        const parts = modelTurn?.parts;

        if (Array.isArray(parts)) {
            parts.forEach((part) => {
                const partRecord = readRecord(part);
                const inlineData = readRecord(partRecord?.inlineData);
                const audioBase64 = inlineData?.data;

                if (typeof audioBase64 === 'string' && audioBase64.length > 0) {
                    const pcmBuffer = Buffer.from(audioBase64, 'base64');

                    if (pcmBuffer.length > 0) {
                        this.onAudio(pcmBuffer);
                    }
                }
            });
        }

        if (serverContent.turnComplete === true) {
            this.flushPendingTranscripts();
            this.onMessage({ type: 'turnComplete' });
        }
    }

    private flushPendingTranscripts(): void {
        const userText = this.pendingUserTranscript.trim();
        const assistantText = this.pendingAssistantTranscript.trim();

        this.pendingUserTranscript = '';
        this.pendingAssistantTranscript = '';

        if (userText !== '') {
            this.recordTurn('user', userText);
            this.onMessage({ type: 'transcript', speaker: 'user', text: userText, isFinal: true });
        }

        if (assistantText !== '') {
            this.recordTurn('model', assistantText);
            this.onMessage({ type: 'transcript', speaker: 'assistant', text: assistantText, isFinal: true });
        }
    }

    private recordTurn(role: 'user' | 'model', text: string): void {
        this.inCallTurns.push({ role, text });

        if (this.inCallTurns.length > MAX_IN_CALL_TURNS) {
            this.inCallTurns.splice(0, this.inCallTurns.length - MAX_IN_CALL_TURNS);
        }
    }

    private async runToolCall(call: ParsedFunctionCall): Promise<void> {
        const controller = new AbortController();
        const startedEpoch = this.sessionEpoch;

        this.activeToolCalls.set(call.id, controller);
        this.emitBotActivity('working');

        let result: VoiceCallBotResult;

        try {
            if (call.name === 'ask_bot') {
                const rawRequest = typeof call.args.request === 'string' ? call.args.request : '';

                result = await this.botBridge.askBot(this.bot.botId, rawRequest, this.actingName, controller.signal);
            } else if (call.name === 'check_bot_status') {
                result = await this.botBridge.checkBotStatus(this.bot.botId);
            } else {
                result = { status: 'error', message: `Unknown tool: ${call.name}.` };
            }
        } catch {
            result = { status: 'error', message: 'Could not run that request right now.' };
        } finally {
            this.activeToolCalls.delete(call.id);
        }

        if (controller.signal.aborted || this.isClosed || startedEpoch !== this.sessionEpoch) {
            return;
        }

        if (result.status === 'approval_required') {
            this.emitBotActivity('approvalRequired', result.summary);
        } else if (this.activeToolCalls.size === 0) {
            this.emitBotActivity('idle');
        }

        const toolResponsePayload = {
            toolResponse: {
                functionResponses: [
                    {
                        id: call.id,
                        name: call.name,
                        response: result,
                    },
                ],
            },
        };
        const serializedResponse = JSON.stringify(toolResponsePayload);
        const currentSocket = this.socket;

        if (!this.isReady || currentSocket === undefined || currentSocket.readyState !== WS_OPEN_STATE) {
            // Session is currently resuming via sessionResumption. Flush once setupComplete arrives.
            this.pendingToolResponses.push(serializedResponse);

            return;
        }

        currentSocket.send(serializedResponse);
    }

    private emitBotActivity(state: VoiceCallBotActivityState, summary?: string): void {
        this.onMessage({
            type: 'botActivity',
            state,
            ...(summary === undefined ? {} : { summary }),
        });
    }

    private forwardAudioChunk(upstream: GeminiUpstreamSocket, pcm16kChunk: Buffer): void {
        const encoded = pcm16kChunk.toString('base64');
        const payload = {
            realtimeInput: {
                audio: {
                    mimeType: INPUT_AUDIO_MIME_TYPE,
                    data: encoded,
                },
            },
        };
        const serialized = JSON.stringify(payload);

        upstream.send(serialized);
    }
}

export {
    GEMINI_LIVE_WS_URL,
    GeminiLiveSession,
    LIVE_TOOL_DECLARATIONS,
    buildSetupPayload,
    buildVoiceSystemInstruction,
    classifyCloseError,
};
export type { GeminiLiveSessionOptions, GeminiUpstreamSocket, UpstreamSocketFactory };
