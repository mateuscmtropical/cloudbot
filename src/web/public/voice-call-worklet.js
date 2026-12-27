/* global AudioWorkletProcessor, registerProcessor, sampleRate */
// Runs inside AudioWorkletGlobalScope as a static 'self' script so CSP stays strict.
// Captures microphone audio, downsamples to 16 kHz mono Int16 PCM, and reports RMS level.

const TARGET_SAMPLE_RATE = 16000;
const CHUNK_SAMPLE_COUNT = 960;

function clampSample(value) {
    if (value > 1) {
        return 1;
    }

    if (value < -1) {
        return -1;
    }

    return value;
}

class VoiceCallCaptureProcessor extends AudioWorkletProcessor {
    constructor() {
        super();
        this.isMuted = false;
        this.pendingSamples = new Int16Array(CHUNK_SAMPLE_COUNT);
        this.pendingOffset = 0;
        this.readCursor = 0;
        this.energySum = 0;
        this.energyCount = 0;

        this.port.onmessage = (event) => {
            if (event.data !== null && typeof event.data === 'object' && typeof event.data.isMuted === 'boolean') {
                this.isMuted = event.data.isMuted;

                if (this.isMuted) {
                    this.pendingOffset = 0;
                    this.energySum = 0;
                    this.energyCount = 0;
                }
            }
        };
    }

    process(inputs) {
        const channel = inputs[0]?.[0];

        if (channel === undefined || channel.length === 0) {
            return true;
        }

        if (this.isMuted) {
            return true;
        }

        const ratio = sampleRate / TARGET_SAMPLE_RATE;

        // Audio DSP inner resampling loop cannot use array methods without per-frame heap allocations.
        // eslint-disable-next-line no-restricted-syntax
        while (this.readCursor < channel.length) {
            const index = Math.floor(this.readCursor);
            const nextIndex = Math.min(index + 1, channel.length - 1);
            const fraction = this.readCursor - index;
            const interpolated = channel[index] + (channel[nextIndex] - channel[index]) * fraction;
            const clamped = clampSample(interpolated);
            const pcmSample = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);

            this.pendingSamples[this.pendingOffset] = pcmSample;
            this.pendingOffset += 1;
            this.energySum += clamped * clamped;
            this.energyCount += 1;
            this.readCursor += ratio;

            if (this.pendingOffset >= CHUNK_SAMPLE_COUNT) {
                const rms = this.energyCount > 0 ? Math.sqrt(this.energySum / this.energyCount) : 0;
                const payload = new Int16Array(this.pendingSamples);

                this.port.postMessage({ pcm: payload.buffer, level: Math.min(1, rms * 3.5) }, [payload.buffer]);
                this.pendingOffset = 0;
                this.energySum = 0;
                this.energyCount = 0;
            }
        }

        this.readCursor -= channel.length;

        return true;
    }
}

registerProcessor('voice-call-capture', VoiceCallCaptureProcessor);
