import { OUTPUT_SAMPLE_RATE, PcmTimeScaler, computeAudioLevel, pcm16LeToFloat32 } from './voiceTimeScale.ts';

interface VoiceCallAudioCallbacks {
    onPcmChunk: (pcm16kBuffer: ArrayBuffer) => void;
    onInputLevel: (level: number) => void;
    onOutputLevel: (level: number) => void;
    onPlaybackStateChange: (isSpeaking: boolean) => void;
    onMediaSessionHangup?: (() => void) | undefined;
    onMediaSessionToggleMute?: (() => void) | undefined;
}

interface WakeLockSentinelLike {
    released?: boolean;
    release: () => Promise<void>;
}

interface WakeLockNavigator {
    wakeLock?: {
        request: (type: 'screen') => Promise<WakeLockSentinelLike>;
    };
}

interface AudioWorkletMessage {
    pcm?: ArrayBuffer;
    level?: number;
}

const WORKLET_URL = '/voice-call-worklet.js';
const WORKLET_PROCESSOR_NAME = 'voice-call-capture';
const PLAYBACK_LEAD_SECONDS = 0.02;

function canUseVoiceCallAudio(): boolean {
    const mediaDevices: Partial<MediaDevices> | undefined = typeof navigator === 'undefined' ? undefined : navigator.mediaDevices;
    const hasMediaDevices = typeof mediaDevices?.getUserMedia === 'function';
    const hasAudioContext = typeof AudioContext !== 'undefined';

    return hasMediaDevices && hasAudioContext;
}

function describeAudioStartError(error: unknown): string {
    if (error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError')) {
        return 'Microphone access was denied.';
    }

    if (error instanceof DOMException && (error.name === 'NotFoundError' || error.name === 'DevicesNotFoundError')) {
        return 'No microphone was found on this device.';
    }

    if (typeof window !== 'undefined' && !window.isSecureContext) {
        return 'Voice calls require a secure HTTPS connection.';
    }

    return 'Could not start the microphone for the voice call.';
}

class VoiceCallAudio {
    private readonly callbacks: VoiceCallAudioCallbacks;
    private readonly timeScaler = new PcmTimeScaler();
    private playbackSpeed = 1;
    private isMuted = false;
    private isStarted = false;
    private audioContext: AudioContext | undefined;
    private mediaStream: MediaStream | undefined;
    private micSource: MediaStreamAudioSourceNode | undefined;
    private workletNode: AudioWorkletNode | undefined;
    private silentGain: GainNode | undefined;
    private outputNode: AudioNode | undefined;
    private audioElement: HTMLAudioElement | undefined;
    private nextPlaybackTime = 0;
    private readonly activeSources = new Set<AudioBufferSourceNode>();
    private wakeLock: WakeLockSentinelLike | undefined;
    private visibilityHandler: (() => void) | undefined;

    constructor(callbacks: VoiceCallAudioCallbacks) {
        this.callbacks = callbacks;
    }

    async start(botName: string): Promise<void> {
        if (this.isStarted) {
            return;
        }

        if (!canUseVoiceCallAudio()) {
            const reason = typeof window !== 'undefined' && !window.isSecureContext
                ? 'Voice calls require a secure HTTPS connection.'
                : 'This browser does not support live voice audio.';

            throw new Error(reason);
        }

        const stream = await navigator.mediaDevices.getUserMedia({
            audio: {
                channelCount: 1,
                echoCancellation: true,
                noiseSuppression: true,
                autoGainControl: true,
            },
        });

        try {
            const context = new AudioContext();

            // Assign immediately so stop() always closes the AudioContext if a later setup step fails.
            this.audioContext = context;
            this.mediaStream = stream;

            if (context.state === 'suspended') {
                await context.resume();
            }

            const rawWorklet: unknown = Reflect.get(context, 'audioWorklet');

            if (typeof rawWorklet !== 'object' || rawWorklet === null || typeof Reflect.get(rawWorklet, 'addModule') !== 'function') {
                throw new Error('This browser does not support AudioWorklet.');
            }

            await context.audioWorklet.addModule(WORKLET_URL);

            const micSource = context.createMediaStreamSource(stream);
            const workletNode = new AudioWorkletNode(context, WORKLET_PROCESSOR_NAME);
            const silentGain = context.createGain();

            silentGain.gain.value = 0;
            workletNode.port.onmessage = (event: MessageEvent<AudioWorkletMessage>) => {
                const payload = event.data;

                if (typeof payload.level === 'number') {
                    this.callbacks.onInputLevel(this.isMuted ? 0 : payload.level);
                }

                if (!this.isMuted && payload.pcm instanceof ArrayBuffer) {
                    this.callbacks.onPcmChunk(payload.pcm);
                }
            };

            micSource.connect(workletNode);
            workletNode.connect(silentGain);
            silentGain.connect(context.destination);

            this.micSource = micSource;
            this.workletNode = workletNode;
            this.silentGain = silentGain;
            await this.setupOutputRoute(context);
            this.isStarted = true;
            this.applyMuteState();
            this.setupMediaSession(botName);
            await this.requestWakeLock();
            this.installVisibilityListener();
        } catch (error: unknown) {
            this.stop();

            throw error;
        }
    }

    setSpeed(speed: number): void {
        this.playbackSpeed = speed;
    }

    setMuted(muted: boolean): void {
        this.isMuted = muted;
        this.applyMuteState();
    }

    enqueuePcm24k(rawBytes: ArrayBuffer): void {
        const context = this.audioContext;
        const destination = this.outputNode;

        if (!this.isStarted || context === undefined || destination === undefined || rawBytes.byteLength < 2) {
            return;
        }

        if (context.state === 'suspended') {
            void context.resume();
        }

        const rawSamples = pcm16LeToFloat32(rawBytes);
        const scaledSamples = this.timeScaler.process(rawSamples, this.playbackSpeed);

        if (scaledSamples.length === 0) {
            return;
        }

        const level = computeAudioLevel(scaledSamples);

        this.callbacks.onOutputLevel(level);

        const audioBuffer = context.createBuffer(1, scaledSamples.length, OUTPUT_SAMPLE_RATE);

        audioBuffer.getChannelData(0)
            .set(scaledSamples);

        const source = context.createBufferSource();

        source.buffer = audioBuffer;
        source.connect(destination);

        const now = context.currentTime;
        const startAt = Math.max(now + PLAYBACK_LEAD_SECONDS, this.nextPlaybackTime);

        this.nextPlaybackTime = startAt + audioBuffer.duration;
        this.activeSources.add(source);
        this.callbacks.onPlaybackStateChange(true);

        source.onended = () => {
            this.activeSources.delete(source);

            if (this.activeSources.size === 0) {
                this.callbacks.onOutputLevel(0);
                this.callbacks.onPlaybackStateChange(false);
            }
        };

        source.start(startAt);
    }

    interruptPlayback(): void {
        this.timeScaler.reset();
        this.activeSources.forEach((source) => {
            try {
                source.stop();
            } catch {
                // Source may have finished just before stop was called.
            }

            source.disconnect();
        });
        this.activeSources.clear();
        this.nextPlaybackTime = 0;
        this.callbacks.onOutputLevel(0);
        this.callbacks.onPlaybackStateChange(false);
    }

    stop(): void {
        this.isStarted = false;
        this.interruptPlayback();

        if (this.visibilityHandler !== undefined) {
            document.removeEventListener('visibilitychange', this.visibilityHandler);
            this.visibilityHandler = undefined;
        }

        this.releaseWakeLock();
        this.clearMediaSession();

        if (this.workletNode !== undefined) {
            this.workletNode.port.onmessage = null;
            this.workletNode.disconnect();
            this.workletNode = undefined;
        }

        this.micSource?.disconnect();
        this.micSource = undefined;
        this.silentGain?.disconnect();
        this.silentGain = undefined;
        this.outputNode = undefined;

        if (this.audioElement !== undefined) {
            this.audioElement.pause();
            this.audioElement.srcObject = null;
            this.audioElement = undefined;
        }

        if (this.mediaStream !== undefined) {
            this.mediaStream.getTracks()
                .forEach((track) => {
                    track.stop();
                });
            this.mediaStream = undefined;
        }

        if (this.audioContext !== undefined) {
            void this.audioContext.close()
                .catch(() => undefined);
            this.audioContext = undefined;
        }

        this.callbacks.onInputLevel(0);
        this.callbacks.onOutputLevel(0);
    }

    private async setupOutputRoute(context: AudioContext): Promise<void> {
        // Routing playback through an <audio> element helps mobile browsers integrate with Media Session and headsets.
        // Verify play() succeeds. If autoplay policy blocks it after async startup hops, fall back to context.destination
        // so playback never stays silent.
        if (typeof context.createMediaStreamDestination === 'function' && typeof document !== 'undefined') {
            try {
                const streamDestination = context.createMediaStreamDestination();
                const audioElement = document.createElement('audio');

                audioElement.autoplay = true;
                audioElement.setAttribute('playsinline', '');
                audioElement.srcObject = streamDestination.stream;
                await audioElement.play();
                this.audioElement = audioElement;
                this.outputNode = streamDestination;

                return;
            } catch {
                // Fall back to direct AudioContext destination when <audio>.play() is refused or unsupported.
            }
        }

        this.outputNode = context.destination;
    }

    private applyMuteState(): void {
        this.mediaStream?.getAudioTracks()
            .forEach((track) => {
                track.enabled = !this.isMuted;
            });
        this.workletNode?.port.postMessage({ isMuted: this.isMuted });

        if (this.isMuted) {
            this.callbacks.onInputLevel(0);
        }
    }

    // Helper keeps TypeScript from narrowing this.isStarted across awaits.
    private hasStopped(): boolean {
        return !this.isStarted;
    }

    private async requestWakeLock(): Promise<void> {
        const wakeNavigator = navigator as unknown as WakeLockNavigator;

        if (wakeNavigator.wakeLock === undefined || this.hasStopped()) {
            return;
        }

        try {
            const sentinel = await wakeNavigator.wakeLock.request('screen');

            // Call may have stopped while wakeLock.request was pending.
            if (this.hasStopped()) {
                void sentinel.release()
                    .catch(() => undefined);

                return;
            }

            this.wakeLock = sentinel;
        } catch {
            // Wake lock is best-effort and may be declined in low-battery mode or background tabs.
            this.wakeLock = undefined;
        }
    }

    private releaseWakeLock(): void {
        const currentLock = this.wakeLock;

        this.wakeLock = undefined;

        if (currentLock !== undefined && currentLock.released !== true) {
            void currentLock.release()
                .catch(() => undefined);
        }
    }

    private installVisibilityListener(): void {
        const onVisibilityChange = (): void => {
            if (!this.isStarted || document.visibilityState !== 'visible') {
                return;
            }

            if (this.audioContext?.state === 'suspended') {
                void this.audioContext.resume()
                    .catch(() => undefined);
            }

            if (this.wakeLock === undefined || this.wakeLock.released === true) {
                void this.requestWakeLock();
            }
        };

        this.visibilityHandler = onVisibilityChange;
        document.addEventListener('visibilitychange', onVisibilityChange);
    }

    private setupMediaSession(botName: string): void {
        if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) {
            return;
        }

        try {
            if (typeof MediaMetadata !== 'undefined') {
                navigator.mediaSession.metadata = new MediaMetadata({
                    title: botName,
                    artist: 'CloudBot voice call',
                });
            }

            navigator.mediaSession.playbackState = 'playing';
            navigator.mediaSession.setActionHandler('stop', () => {
                this.callbacks.onMediaSessionHangup?.();
            });
            navigator.mediaSession.setActionHandler('pause', () => {
                this.callbacks.onMediaSessionToggleMute?.();
            });
            navigator.mediaSession.setActionHandler('play', () => {
                this.callbacks.onMediaSessionToggleMute?.();
            });
        } catch {
            // Optional OS media controls may be unavailable in some browsers.
        }
    }

    private clearMediaSession(): void {
        if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) {
            return;
        }

        try {
            navigator.mediaSession.playbackState = 'none';
            navigator.mediaSession.metadata = null;
            navigator.mediaSession.setActionHandler('stop', null);
            navigator.mediaSession.setActionHandler('pause', null);
            navigator.mediaSession.setActionHandler('play', null);
        } catch {
            // Safe to ignore when mediaSession handlers were not supported.
        }
    }
}

export { VoiceCallAudio, canUseVoiceCallAudio, describeAudioStartError };
export type { VoiceCallAudioCallbacks };
