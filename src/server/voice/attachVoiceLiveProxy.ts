import type { IncomingMessage, Server } from 'node:http';

import type { RawData, WebSocket } from 'ws';

import { ACTING_PERSON_HEADER, HUB_TRUST_HEADER } from '../../shared/hubProtocol.ts';
import {
    isVoiceCallLanguageCode,
    isVoiceCallVoiceId,
} from '../../shared/voiceCallTypes.ts';
import type {
    VoiceCallClientMessage,
    VoiceCallLanguageCode,
    VoiceCallServerMessage,
    VoiceCallVoiceId,
} from '../../shared/voiceCallTypes.ts';
import { isValidHubSecret } from '../access/hubSession.ts';
import type { SetupAccess } from '../access/SetupAccess.ts';
import { attachSessionSocket } from '../desktop/attachVncProxy.ts';
import { GeminiLiveSession } from './GeminiLiveSession.ts';
import type { UpstreamSocketFactory } from './GeminiLiveSession.ts';
import type { VoiceCallBotBridge } from './VoiceCallBotBridge.ts';
import type { VoiceCallConfig } from './VoiceCallConfig.ts';

interface VoiceLiveProxyOptions {
    server: Server;
    access: SetupAccess;
    hubSecret?: string | undefined;
    isGroup?: boolean | undefined;
    publicUrl?: string | undefined;
    config: VoiceCallConfig;
    botBridge: Pick<VoiceCallBotBridge, 'getBotIdentity' | 'askBot' | 'checkBotStatus'>;
    upstreamBaseUrl?: string | undefined;
    createUpstreamSocket?: UpstreamSocketFactory | undefined;
    heartbeatIntervalMs?: number | undefined;
}

const VOICE_LIVE_PATH = '/api/voice/live';
const DEFAULT_HEARTBEAT_INTERVAL_MS = 20_000;
const MAX_CLIENT_AUDIO_CHUNK_BYTES = 256 * 1024;
const MAX_BUFFERED_AUDIO_BYTES = 2 * 1024 * 1024;

function readUpgradeActingName(request: IncomingMessage, hubSecret: string | undefined, isGroup: boolean): string | undefined {
    if (!isGroup) {
        return undefined;
    }

    const presentedSecret = request.headers[HUB_TRUST_HEADER];
    const secretText = typeof presentedSecret === 'string' ? presentedSecret : undefined;

    if (!isValidHubSecret(secretText, hubSecret)) {
        return undefined;
    }

    const actingHeader = request.headers[ACTING_PERSON_HEADER];

    return typeof actingHeader === 'string' && actingHeader.trim() !== '' ? actingHeader.trim() : undefined;
}

function isSocketOpen(socket: WebSocket): boolean {
    return socket.readyState === socket.OPEN;
}

function sendJsonMessage(clientSocket: WebSocket, message: VoiceCallServerMessage): void {
    if (!isSocketOpen(clientSocket)) {
        return;
    }

    const serialized = JSON.stringify(message);

    clientSocket.send(serialized);
}

function parseClientMessage(rawText: string): VoiceCallClientMessage | undefined {
    let parsed: unknown;

    try {
        parsed = JSON.parse(rawText);
    } catch {
        return undefined;
    }

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return undefined;
    }

    const record = parsed as Record<string, unknown>;
    const messageType = record.type;

    if (messageType === 'end') {
        return { type: 'end' };
    }

    if (messageType === 'start') {
        if (typeof record.botId !== 'string' || record.botId.trim() === '') {
            return undefined;
        }

        const voice = isVoiceCallVoiceId(record.voice) ? record.voice : undefined;
        const language = isVoiceCallLanguageCode(record.language) ? record.language : undefined;

        return {
            type: 'start',
            botId: record.botId.trim(),
            ...(voice === undefined ? {} : { voice }),
            ...(language === undefined ? {} : { language }),
        };
    }

    if (messageType === 'updateConfig') {
        const voice = isVoiceCallVoiceId(record.voice) ? record.voice : undefined;
        const language = isVoiceCallLanguageCode(record.language) ? record.language : undefined;

        if (voice === undefined && language === undefined) {
            return undefined;
        }

        return {
            type: 'updateConfig',
            ...(voice === undefined ? {} : { voice }),
            ...(language === undefined ? {} : { language }),
        };
    }

    return undefined;
}

function rawDataToBuffer(rawData: RawData): Buffer {
    if (Buffer.isBuffer(rawData)) {
        return rawData;
    }

    if (Array.isArray(rawData)) {
        return Buffer.concat(rawData);
    }

    return Buffer.from(rawData);
}

function handleVoiceClientConnection(
    clientSocket: WebSocket,
    request: IncomingMessage,
    options: VoiceLiveProxyOptions,
): void {
    const actingName = readUpgradeActingName(request, options.hubSecret, options.isGroup === true);
    const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    let session: GeminiLiveSession | undefined;
    let isStarting = false;
    let isAlive = true;

    const cleanup = (): void => {
        clearInterval(heartbeatTimer);

        if (session !== undefined) {
            const activeSession = session;

            session = undefined;
            activeSession.close();
        }
    };

    const heartbeatTimer = setInterval(() => {
        if (!isAlive) {
            cleanup();
            clientSocket.terminate();

            return;
        }

        isAlive = false;

        if (clientSocket.readyState === clientSocket.OPEN) {
            clientSocket.ping();
        }
    }, heartbeatIntervalMs);

    heartbeatTimer.unref();

    clientSocket.on('pong', () => {
        isAlive = true;
    });

    async function startCall(
        botId: string,
        requestedVoice: VoiceCallVoiceId | undefined,
        requestedLanguage: VoiceCallLanguageCode | undefined,
    ): Promise<void> {
        if (session !== undefined || isStarting) {
            return;
        }

        isStarting = true;

        try {
            const apiKey = options.config.readApiKey();

            if (apiKey === undefined) {
                sendJsonMessage(clientSocket, {
                    type: 'error',
                    code: 'missingKey',
                    message: 'Add your Google AI Studio API key in Voice call settings to start a call.',
                    recoverable: false,
                });
                clientSocket.close(1000, 'Missing API key');

                return;
            }

            const identity = await options.botBridge.getBotIdentity(botId);

            if (!isSocketOpen(clientSocket)) {
                return;
            }

            if (identity === undefined) {
                sendJsonMessage(clientSocket, {
                    type: 'error',
                    code: 'botNotFound',
                    message: 'This bot is no longer available.',
                    recoverable: false,
                });
                clientSocket.close(1000, 'Bot not found');

                return;
            }

            const savedSettings = await options.config.readSettings();

            if (!isSocketOpen(clientSocket)) {
                return;
            }

            const voice = requestedVoice ?? savedSettings.voice;
            const language = requestedLanguage ?? savedSettings.language;

            session = new GeminiLiveSession({
                apiKey,
                model: options.config.model,
                bot: identity,
                actingName,
                voice,
                language,
                botBridge: options.botBridge,
                upstreamBaseUrl: options.upstreamBaseUrl,
                createUpstreamSocket: options.createUpstreamSocket,
                onMessage: (serverMessage) => {
                    sendJsonMessage(clientSocket, serverMessage);
                },
                onAudio: (pcmChunk) => {
                    if (clientSocket.readyState === clientSocket.OPEN && clientSocket.bufferedAmount <= MAX_BUFFERED_AUDIO_BYTES) {
                        clientSocket.send(pcmChunk);
                    }
                },
                onClosed: (reason) => {
                    sendJsonMessage(clientSocket, {
                        type: 'closed',
                        ...(reason === undefined ? {} : { reason }),
                    });

                    if (clientSocket.readyState === clientSocket.OPEN) {
                        clientSocket.close(1000, 'Voice call closed');
                    }
                },
            });
            session.start();
        } catch {
            // Never log raw errors from vault or storage because they could carry sensitive details.
            sendJsonMessage(clientSocket, {
                type: 'error',
                code: 'upstreamError',
                message: 'Could not start the voice call right now. Try again.',
                recoverable: true,
            });

            if (isSocketOpen(clientSocket)) {
                clientSocket.close(1011, 'Voice call start failed');
            }
        } finally {
            isStarting = false;
        }
    }

    clientSocket.on('message', (data: RawData, isBinary: boolean) => {
        isAlive = true;

        if (isBinary) {
            const buffer = rawDataToBuffer(data);

            if (buffer.length > MAX_CLIENT_AUDIO_CHUNK_BYTES) {
                return;
            }

            session?.sendAudioChunk(buffer);

            return;
        }

        const rawText = rawDataToBuffer(data)
            .toString('utf8');
        const message = parseClientMessage(rawText);

        if (message === undefined) {
            sendJsonMessage(clientSocket, {
                type: 'error',
                code: 'badRequest',
                message: 'Invalid voice call message.',
                recoverable: true,
            });

            return;
        }

        if (message.type === 'start') {
            void startCall(message.botId, message.voice, message.language);

            return;
        }

        if (message.type === 'updateConfig') {
            session?.updateConfig({ voice: message.voice, language: message.language });

            return;
        }

        cleanup();

        if (clientSocket.readyState === clientSocket.OPEN) {
            clientSocket.close(1000, 'Ended by client');
        }
    });

    clientSocket.on('close', cleanup);
    clientSocket.on('error', cleanup);
}

function attachVoiceLiveProxy(options: VoiceLiveProxyOptions): void {
    attachSessionSocket({
        server: options.server,
        access: options.access,
        hubSecret: options.hubSecret,
        path: VOICE_LIVE_PATH,
        publicUrl: options.publicUrl,
        accept: (webSocket, request) => {
            handleVoiceClientConnection(webSocket, request, options);
        },
    });
}

export { VOICE_LIVE_PATH, attachVoiceLiveProxy, parseClientMessage };
export type { VoiceLiveProxyOptions };
