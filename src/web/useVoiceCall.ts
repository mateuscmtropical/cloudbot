import { useCallback, useEffect, useRef, useState } from 'react';

import {
    DEFAULT_VOICE_CALL_SETTINGS,
} from '../shared/voiceCallTypes.ts';
import type {
    VoiceCallBotActivityState,
    VoiceCallClientMessage,
    VoiceCallLanguageCode,
    VoiceCallReconnectReason,
    VoiceCallServerMessage,
    VoiceCallSettings,
    VoiceCallSpeed,
    VoiceCallVoiceId,
} from '../shared/voiceCallTypes.ts';
import { RequestFailedError, getVoiceCallConfig, saveVoiceCallKey, updateVoiceCallSettings } from './apiClient.ts';
import { VoiceCallAudio, describeAudioStartError } from './voiceCallAudio.ts';

type VoiceCallStatus = 'idle' | 'connecting' | 'active' | 'reconnecting';

interface VoiceCallCaption {
    id: string;
    speaker: 'user' | 'assistant';
    text: string;
    isFinal: boolean;
}

interface VoiceCallAudioEngine {
    start: (botName: string) => Promise<void>;
    setSpeed: (speed: number) => void;
    setMuted: (muted: boolean) => void;
    enqueuePcm24k: (rawBytes: ArrayBuffer) => void;
    interruptPlayback: () => void;
    stop: () => void;
}

interface VoiceCallSocketLike {
    readonly readyState: number;
    binaryType: BinaryType;
    onopen: ((event: Event) => void) | null;
    onmessage: ((event: MessageEvent) => void) | null;
    onerror: ((event: Event) => void) | null;
    onclose: ((event: CloseEvent) => void) | null;
    send: (data: string | ArrayBuffer) => void;
    close: (code?: number, reason?: string) => void;
}

interface UseVoiceCallOptions {
    botId: string | undefined;
    botName: string;
    createAudio?: ((callbacks: ConstructorParameters<typeof VoiceCallAudio>[0]) => VoiceCallAudioEngine) | undefined;
    createSocket?: ((url: string) => VoiceCallSocketLike) | undefined;
}

interface VoiceCallController {
    status: VoiceCallStatus;
    isCallActive: boolean;
    isExpanded: boolean;
    isMuted: boolean;
    isSpeaking: boolean;
    elapsedSeconds: number;
    settings: VoiceCallSettings;
    waveformLevels: number[];
    botActivity: VoiceCallBotActivityState;
    approvalSummary: string | undefined;
    reconnectReason: VoiceCallReconnectReason | undefined;
    captions: VoiceCallCaption[];
    errorText: string | undefined;
    isKeySetupOpen: boolean;
    canManageKey: boolean;
    isSavingKey: boolean;
    keySetupError: string | undefined;
    startCall: () => Promise<void>;
    endCall: () => void;
    toggleMute: () => void;
    setExpanded: (expanded: boolean) => void;
    setVoice: (voice: VoiceCallVoiceId) => void;
    setSpeed: (speed: VoiceCallSpeed) => void;
    setLanguage: (language: VoiceCallLanguageCode) => void;
    submitApiKeyAndCall: (apiKey: string) => Promise<void>;
    closeKeySetup: () => void;
    clearError: () => void;
}

const WAVEFORM_BAR_COUNT = 24;
const EMPTY_WAVEFORM: number[] = Array.from({ length: WAVEFORM_BAR_COUNT }, () => 0);
const WAVEFORM_TICK_MS = 70;
const MAX_CAPTIONS = 20;
const WS_OPEN_STATE = 1;

function buildVoiceLiveSocketUrl(): string {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';

    return `${protocol}//${window.location.host}/api/voice/live`;
}

function defaultCreateSocket(url: string): VoiceCallSocketLike {
    return new WebSocket(url);
}

function defaultCreateAudio(callbacks: ConstructorParameters<typeof VoiceCallAudio>[0]): VoiceCallAudioEngine {
    return new VoiceCallAudio(callbacks);
}

function formatCallDuration(totalSeconds: number): string {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    const paddedSeconds = String(seconds)
        .padStart(2, '0');

    return `${String(minutes)}:${paddedSeconds}`;
}

function computeWaveformBars(
    previous: number[],
    level: number,
    phase: number,
    isPulsing: boolean,
    isMuted: boolean,
): number[] {
    if (isMuted && !isPulsing && level < 0.02) {
        return previous.map(bar => (bar < 0.02 ? 0 : bar * 0.6));
    }

    const center = (WAVEFORM_BAR_COUNT - 1) / 2;

    return previous.map((current, index) => {
        const distance = Math.abs(index - center) / center;
        const envelope = Math.max(0.18, 1 - distance * distance * 0.85);
        const ripple = isPulsing
            ? (0.22 + 0.16 * Math.sin(phase * 0.25 + index * 0.55)) * envelope
            : 0;
        const sineWave = Math.sin(phase * 0.45 + index * 0.9);
        const voiceModulation = 0.55 + 0.45 * Math.abs(sineWave);
        const voiceShape = level > 0.02
            ? level * envelope * voiceModulation
            : 0;
        const rawTarget = Math.max(ripple, voiceShape);
        const target = Math.min(1, rawTarget);

        return current * 0.45 + target * 0.55;
    });
}

function parseServerMessage(rawText: string): VoiceCallServerMessage | undefined {
    try {
        const parsed: unknown = JSON.parse(rawText);

        if (typeof parsed !== 'object' || parsed === null) {
            return undefined;
        }

        return parsed as VoiceCallServerMessage;
    } catch {
        return undefined;
    }
}

function sendClientMessage(socket: VoiceCallSocketLike | undefined, message: VoiceCallClientMessage): void {
    if (socket === undefined || socket.readyState !== WS_OPEN_STATE) {
        return;
    }

    const serialized = JSON.stringify(message);

    socket.send(serialized);
}

function useVoiceCall({ botId, botName, createAudio = defaultCreateAudio, createSocket = defaultCreateSocket }: UseVoiceCallOptions): VoiceCallController {
    const [status, setStatus] = useState<VoiceCallStatus>('idle');
    const [isExpanded, setIsExpanded] = useState(false);
    const [isMuted, setIsMuted] = useState(false);
    const [isSpeaking, setIsSpeaking] = useState(false);
    const [elapsedSeconds, setElapsedSeconds] = useState(0);
    const [settings, setSettings] = useState<VoiceCallSettings>(DEFAULT_VOICE_CALL_SETTINGS);
    const [waveformLevels, setWaveformLevels] = useState<number[]>(EMPTY_WAVEFORM);
    const [botActivity, setBotActivity] = useState<VoiceCallBotActivityState>('idle');
    const [approvalSummary, setApprovalSummary] = useState<string | undefined>(undefined);
    const [reconnectReason, setReconnectReason] = useState<VoiceCallReconnectReason | undefined>(undefined);
    const [captions, setCaptions] = useState<VoiceCallCaption[]>([]);
    const [errorText, setErrorText] = useState<string | undefined>(undefined);
    const [isKeySetupOpen, setIsKeySetupOpen] = useState(false);
    const [canManageKey, setCanManageKey] = useState(true);
    const [isSavingKey, setIsSavingKey] = useState(false);
    const [keySetupError, setKeySetupError] = useState<string | undefined>(undefined);

    const socketRef = useRef<VoiceCallSocketLike | undefined>(undefined);
    const audioRef = useRef<VoiceCallAudioEngine | undefined>(undefined);
    const settingsRef = useRef<VoiceCallSettings>(settings);
    const isMutedRef = useRef(isMuted);
    const inputLevelRef = useRef(0);
    const outputLevelRef = useRef(0);
    const isEndingRef = useRef(false);
    const isMountedRef = useRef(true);
    const isStartingRef = useRef(false);
    const statusRef = useRef<VoiceCallStatus>(status);
    const latestBotIdRef = useRef<string | undefined>(botId);
    const callGenerationRef = useRef(0);
    const captionIdRef = useRef(0);
    const activeBotIdRef = useRef<string | undefined>(undefined);

    useEffect(() => {
        settingsRef.current = settings;
    }, [settings]);

    useEffect(() => {
        isMutedRef.current = isMuted;
    }, [isMuted]);

    useEffect(() => {
        statusRef.current = status;
    }, [status]);

    useEffect(() => {
        latestBotIdRef.current = botId;
    }, [botId]);

    useEffect(() => {
        isMountedRef.current = true;

        return () => {
            isMountedRef.current = false;
        };
    }, []);

    const teardownCall = useCallback((nextError?: string): void => {
        callGenerationRef.current += 1;
        isEndingRef.current = true;
        isStartingRef.current = false;

        const currentSocket = socketRef.current;

        socketRef.current = undefined;

        if (currentSocket !== undefined) {
            currentSocket.onopen = null;
            currentSocket.onmessage = null;
            currentSocket.onerror = null;
            currentSocket.onclose = null;
            sendClientMessage(currentSocket, { type: 'end' });
            currentSocket.close(1000, 'Ended');
        }

        const currentAudio = audioRef.current;

        audioRef.current = undefined;
        currentAudio?.stop();

        inputLevelRef.current = 0;
        outputLevelRef.current = 0;
        activeBotIdRef.current = undefined;
        setStatus('idle');
        setIsExpanded(false);
        setIsMuted(false);
        setIsSpeaking(false);
        setElapsedSeconds(0);
        setWaveformLevels(EMPTY_WAVEFORM);
        setBotActivity('idle');
        setApprovalSummary(undefined);
        setReconnectReason(undefined);

        if (nextError !== undefined) {
            setErrorText(nextError);
        }
    }, []);

    // End or cancel any call/start in flight if the user switches to another bot or thread.
    useEffect(() => {
        if (activeBotIdRef.current !== undefined && activeBotIdRef.current !== botId) {
            teardownCall();
        } else if (isStartingRef.current) {
            callGenerationRef.current += 1;
            isStartingRef.current = false;
        }
    }, [botId, teardownCall]);

    useEffect(() => () => {
        teardownCall();
    }, [teardownCall]);

    // Elapsed call timer runs while the call is active or reconnecting.
    useEffect(() => {
        if (status !== 'active' && status !== 'reconnecting') {
            return;
        }

        const timer = window.setInterval(() => {
            setElapsedSeconds(seconds => seconds + 1);
        }, 1000);

        return () => {
            window.clearInterval(timer);
        };
    }, [status]);

    // Smooth waveform animation driven by real microphone / speaker audio levels.
    useEffect(() => {
        if (status === 'idle') {
            return;
        }

        let tick = 0;
        const timer = window.setInterval(() => {
            tick += 1;
            const activeLevel = Math.max(inputLevelRef.current, outputLevelRef.current);
            const isPulsing = status === 'connecting' || status === 'reconnecting' || botActivity === 'working';

            setWaveformLevels(previous => computeWaveformBars(previous, activeLevel, tick, isPulsing, isMutedRef.current));
        }, WAVEFORM_TICK_MS);

        return () => {
            window.clearInterval(timer);
        };
    }, [status, botActivity]);

    const toggleMute = useCallback((): void => {
        setIsMuted((previous) => {
            const next = !previous;

            isMutedRef.current = next;
            audioRef.current?.setMuted(next);

            return next;
        });
    }, []);

    const upsertCaption = useCallback((speaker: 'user' | 'assistant', text: string, isFinal: boolean): void => {
        const cleaned = text.trim();

        if (cleaned === '') {
            return;
        }

        setCaptions((previous) => {
            const openIndex = previous.findLastIndex(entry => entry.speaker === speaker && !entry.isFinal);

            if (openIndex >= 0) {
                const existing = previous[openIndex];

                if (existing !== undefined) {
                    const updated: VoiceCallCaption = { ...existing, text: cleaned, isFinal };

                    return [
                        ...previous.slice(0, openIndex),
                        updated,
                        ...previous.slice(openIndex + 1),
                    ];
                }
            }

            captionIdRef.current += 1;
            const entry: VoiceCallCaption = {
                id: `caption-${String(captionIdRef.current)}`,
                speaker,
                text: cleaned,
                isFinal,
            };

            return [...previous, entry].slice(-MAX_CAPTIONS);
        });
    }, []);

    // Helper keeps TypeScript from narrowing mutable ref values across awaits.
    const isStaleTarget = useCallback((targetBotId: string, generation?: number): boolean => {
        const isWrongGeneration = generation !== undefined && callGenerationRef.current !== generation;

        return !isMountedRef.current || latestBotIdRef.current !== targetBotId || isWrongGeneration;
    }, []);

    const launchConnectedCall = useCallback(async (targetBotId: string, activeSettings: VoiceCallSettings): Promise<void> => {
        if (isStaleTarget(targetBotId)) {
            return;
        }

        // Defensively release any prior audio/socket before starting a new call.
        const staleSocket = socketRef.current;

        socketRef.current = undefined;
        staleSocket?.close(1000, 'Replaced');
        audioRef.current?.stop();
        audioRef.current = undefined;

        callGenerationRef.current += 1;
        const generation = callGenerationRef.current;

        isEndingRef.current = false;
        activeBotIdRef.current = targetBotId;
        settingsRef.current = activeSettings;
        setErrorText(undefined);
        setCaptions([]);
        setBotActivity('idle');
        setApprovalSummary(undefined);
        setReconnectReason(undefined);
        setElapsedSeconds(0);
        setIsMuted(false);
        statusRef.current = 'connecting';
        setStatus('connecting');

        const audioEngine = createAudio({
            onPcmChunk: (pcm16kBuffer) => {
                if (callGenerationRef.current !== generation) {
                    return;
                }

                const activeSocket = socketRef.current;

                if (activeSocket !== undefined && activeSocket.readyState === WS_OPEN_STATE) {
                    activeSocket.send(pcm16kBuffer);
                }
            },
            onInputLevel: (level) => {
                if (callGenerationRef.current === generation) {
                    inputLevelRef.current = level;
                }
            },
            onOutputLevel: (level) => {
                if (callGenerationRef.current === generation) {
                    outputLevelRef.current = level;
                }
            },
            onPlaybackStateChange: (speaking) => {
                if (callGenerationRef.current === generation) {
                    setIsSpeaking(speaking);
                }
            },
            onMediaSessionHangup: () => {
                teardownCall();
            },
            onMediaSessionToggleMute: () => {
                toggleMute();
            },
        });

        audioEngine.setSpeed(settingsRef.current.speed);
        audioRef.current = audioEngine;

        try {
            await audioEngine.start(botName);
        } catch (error: unknown) {
            if (callGenerationRef.current === generation) {
                const reason = describeAudioStartError(error);

                teardownCall(reason);
            }

            return;
        }

        if (isStaleTarget(targetBotId, generation)) {
            audioEngine.stop();

            if (audioRef.current === audioEngine) {
                audioRef.current = undefined;
            }

            return;
        }

        const socketUrl = buildVoiceLiveSocketUrl();
        const socket = createSocket(socketUrl);

        socket.binaryType = 'arraybuffer';
        socketRef.current = socket;

        socket.onopen = () => {
            if (isStaleTarget(targetBotId, generation)) {
                socket.close(1000, 'Stale');

                return;
            }

            // Read latest settingsRef so voice/language picked while connecting are honored immediately.
            sendClientMessage(socket, {
                type: 'start',
                botId: targetBotId,
                voice: settingsRef.current.voice,
                language: settingsRef.current.language,
            });
        };

        socket.onmessage = (event: MessageEvent) => {
            if (callGenerationRef.current !== generation) {
                return;
            }

            if (event.data instanceof ArrayBuffer) {
                audioEngine.enqueuePcm24k(event.data);

                return;
            }

            if (event.data instanceof Blob) {
                void event.data.arrayBuffer()
                    .then((buffer) => {
                        if (callGenerationRef.current === generation) {
                            audioEngine.enqueuePcm24k(buffer);
                        }
                    });

                return;
            }

            if (typeof event.data !== 'string') {
                return;
            }

            const message = parseServerMessage(event.data);

            if (message === undefined) {
                return;
            }

            switch (message.type) {
                case 'ready':
                    setStatus('active');
                    setReconnectReason(undefined);
                    break;
                case 'reconnecting':
                    setStatus('reconnecting');
                    setReconnectReason(message.reason);
                    audioEngine.interruptPlayback();
                    break;
                case 'interrupted':
                    audioEngine.interruptPlayback();
                    break;
                case 'turnComplete':
                    break;
                case 'transcript':
                    upsertCaption(message.speaker, message.text, message.isFinal);
                    break;
                case 'botActivity':
                    setBotActivity(message.state);
                    setApprovalSummary(message.state === 'approvalRequired' ? message.summary : undefined);
                    break;
                case 'error':
                    if (message.code === 'missingKey') {
                        teardownCall();
                        setIsKeySetupOpen(true);
                    } else {
                        teardownCall(message.message);
                    }
                    break;
                case 'closed':
                    if (!isEndingRef.current) {
                        teardownCall(message.reason);
                    }
                    break;
            }
        };

        socket.onerror = () => {
            if (callGenerationRef.current === generation && !isEndingRef.current) {
                teardownCall('Could not connect to the voice call server.');
            }
        };

        socket.onclose = () => {
            if (callGenerationRef.current === generation && !isEndingRef.current) {
                teardownCall();
            }
        };
    }, [botName, createAudio, createSocket, isStaleTarget, teardownCall, toggleMute, upsertCaption]);

    const startCall = useCallback(async (): Promise<void> => {
        if (botId === undefined || statusRef.current !== 'idle' || isStartingRef.current) {
            return;
        }

        const targetBotId = botId;
        const startGeneration = callGenerationRef.current;

        isStartingRef.current = true;
        setErrorText(undefined);

        try {
            const config = await getVoiceCallConfig();

            if (isStaleTarget(targetBotId, startGeneration)) {
                return;
            }

            settingsRef.current = config.settings;
            setSettings(config.settings);
            setCanManageKey(config.canManageKey);

            if (!config.hasApiKey) {
                setKeySetupError(undefined);
                setIsKeySetupOpen(true);

                return;
            }

            await launchConnectedCall(targetBotId, config.settings);
        } catch (error: unknown) {
            if (isStaleTarget(targetBotId)) {
                return;
            }

            const message = error instanceof RequestFailedError && error.serverMessage !== undefined
                ? error.serverMessage
                : 'Could not check voice call settings. Try again.';

            setErrorText(message);
        } finally {
            isStartingRef.current = false;
        }
    }, [botId, isStaleTarget, launchConnectedCall]);

    const submitApiKeyAndCall = useCallback(async (apiKey: string): Promise<void> => {
        if (botId === undefined || isStartingRef.current) {
            return;
        }

        const targetBotId = botId;
        const startGeneration = callGenerationRef.current;

        isStartingRef.current = true;
        setIsSavingKey(true);
        setKeySetupError(undefined);

        try {
            const updated = await saveVoiceCallKey(apiKey);

            if (isStaleTarget(targetBotId, startGeneration)) {
                return;
            }

            settingsRef.current = updated.settings;
            setSettings(updated.settings);
            setCanManageKey(updated.canManageKey);
            setIsKeySetupOpen(false);
            await launchConnectedCall(targetBotId, updated.settings);
        } catch (error: unknown) {
            if (isStaleTarget(targetBotId)) {
                return;
            }

            const message = error instanceof RequestFailedError && error.serverMessage !== undefined
                ? error.serverMessage
                : 'Could not verify or save that API key. Try again.';

            setKeySetupError(message);
        } finally {
            isStartingRef.current = false;

            if (isMountedRef.current) {
                setIsSavingKey(false);
            }
        }
    }, [botId, isStaleTarget, launchConnectedCall]);

    const setVoice = useCallback((voice: VoiceCallVoiceId): void => {
        settingsRef.current = { ...settingsRef.current, voice };
        setSettings(previous => ({ ...previous, voice }));
        sendClientMessage(socketRef.current, { type: 'updateConfig', voice });
        void updateVoiceCallSettings({ voice })
            .catch(() => undefined);
    }, []);

    const setSpeed = useCallback((speed: VoiceCallSpeed): void => {
        settingsRef.current = { ...settingsRef.current, speed };
        setSettings(previous => ({ ...previous, speed }));
        audioRef.current?.setSpeed(speed);
        void updateVoiceCallSettings({ speed })
            .catch(() => undefined);
    }, []);

    const setLanguage = useCallback((language: VoiceCallLanguageCode): void => {
        settingsRef.current = { ...settingsRef.current, language };
        setSettings(previous => ({ ...previous, language }));
        sendClientMessage(socketRef.current, { type: 'updateConfig', language });
        void updateVoiceCallSettings({ language })
            .catch(() => undefined);
    }, []);

    const endCall = useCallback((): void => {
        teardownCall();
    }, [teardownCall]);

    const closeKeySetup = useCallback((): void => {
        callGenerationRef.current += 1;
        setIsKeySetupOpen(false);
        setKeySetupError(undefined);
    }, []);

    const clearError = useCallback((): void => {
        setErrorText(undefined);
    }, []);

    return {
        status,
        isCallActive: status !== 'idle',
        isExpanded,
        isMuted,
        isSpeaking,
        elapsedSeconds,
        settings,
        waveformLevels,
        botActivity,
        approvalSummary,
        reconnectReason,
        captions,
        errorText,
        isKeySetupOpen,
        canManageKey,
        isSavingKey,
        keySetupError,
        startCall,
        endCall,
        toggleMute,
        setExpanded: setIsExpanded,
        setVoice,
        setSpeed,
        setLanguage,
        submitApiKeyAndCall,
        closeKeySetup,
        clearError,
    };
}

export { WAVEFORM_BAR_COUNT, computeWaveformBars, formatCallDuration, useVoiceCall };
export type { UseVoiceCallOptions, VoiceCallAudioEngine, VoiceCallCaption, VoiceCallController, VoiceCallSocketLike, VoiceCallStatus };
