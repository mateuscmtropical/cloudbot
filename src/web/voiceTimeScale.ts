// Pure PCM utilities and stateful pitch-preserving overlap-add time scaling for 24 kHz mono speech.

const OUTPUT_SAMPLE_RATE = 24_000;
const FRAME_SIZE = 768;
const OVERLAP_SIZE = 384;
const MIN_SPEED = 0.5;
const MAX_SPEED = 2.5;

function pcm16LeToFloat32(bytes: ArrayBuffer): Float32Array {
    const sampleCount = Math.floor(bytes.byteLength / 2);
    const view = new DataView(bytes);
    const output = new Float32Array(sampleCount);

    // Typed-array PCM decoding avoids temporary boxed number arrays in the hot audio callback.
    // eslint-disable-next-line no-restricted-syntax
    for (let index = 0; index < sampleCount; index += 1) {
        const sample = view.getInt16(index * 2, true);

        output[index] = sample / 32_768;
    }

    return output;
}

function computeAudioLevel(samples: Float32Array): number {
    if (samples.length === 0) {
        return 0;
    }

    let sumSquares = 0;

    // Hot-path RMS metering over a Float32Array without allocating copies.
    // eslint-disable-next-line no-restricted-syntax
    for (let index = 0; index < samples.length; index += 1) {
        const sample = samples[index] ?? 0;

        sumSquares += sample * sample;
    }

    const rms = Math.sqrt(sumSquares / samples.length);

    return Math.min(1, rms * 3.5);
}

function createHannWindow(size: number): Float32Array {
    const window = new Float32Array(size);

    // Precomputed once at module load for overlap-add synthesis.
    // eslint-disable-next-line no-restricted-syntax
    for (let index = 0; index < size; index += 1) {
        const phase = (2 * Math.PI * index) / (size - 1);

        window[index] = 0.5 * (1 - Math.cos(phase));
    }

    return window;
}

const HANN_WINDOW = createHannWindow(FRAME_SIZE);

function clampSpeed(rawSpeed: number): number {
    const flooredSpeed = Math.max(MIN_SPEED, rawSpeed);

    return Math.min(MAX_SPEED, flooredSpeed);
}

function concatFloat32(first: Float32Array, second: Float32Array): Float32Array {
    if (first.length === 0) {
        return second;
    }

    if (second.length === 0) {
        return first;
    }

    const merged = new Float32Array(first.length + second.length);

    merged.set(first, 0);
    merged.set(second, first.length);

    return merged;
}

// Stateful streaming overlap-add time scaler that preserves trailing samples across chunks
// so non-1x playback never drops audio between WebSocket frames.
class PcmTimeScaler {
    private inputRemainder: Float32Array = new Float32Array(0);
    private overlapTail: Float32Array = new Float32Array(OVERLAP_SIZE);
    private hasOverlapTail = false;

    process(samples: Float32Array, rawSpeed: number): Float32Array {
        const speed = clampSpeed(rawSpeed);

        if (Math.abs(speed - 1) < 0.01) {
            if (this.inputRemainder.length === 0) {
                this.hasOverlapTail = false;

                return samples;
            }

            const flushed = concatFloat32(this.inputRemainder, samples);

            this.inputRemainder = new Float32Array(0);
            this.hasOverlapTail = false;

            return flushed;
        }

        const combined = concatFloat32(this.inputRemainder, samples);

        if (combined.length < FRAME_SIZE) {
            this.inputRemainder = combined;

            return new Float32Array(0);
        }

        const roundedHop = Math.round(OVERLAP_SIZE * speed);
        const analysisHop = Math.max(1, roundedHop);
        const frameCount = Math.floor((combined.length - FRAME_SIZE) / analysisHop) + 1;
        const consumedInput = frameCount * analysisHop;

        this.inputRemainder = combined.slice(consumedInput);

        const emitLength = frameCount * OVERLAP_SIZE;
        const output = new Float32Array(emitLength);
        const nextTail = new Float32Array(OVERLAP_SIZE);

        if (this.hasOverlapTail) {
            output.set(this.overlapTail, 0);
        } else {
            // Seed the first half-frame smoothly so startup has no gain drop.
            // eslint-disable-next-line no-restricted-syntax
            for (let sampleIndex = 0; sampleIndex < OVERLAP_SIZE; sampleIndex += 1) {
                const weight = HANN_WINDOW[sampleIndex] ?? 0;
                const sample = combined[sampleIndex] ?? 0;

                output[sampleIndex] = sample * (1 - weight);
            }
        }

        // Overlap-add synthesis over contiguous Float32 buffers with 50% Hann overlap (weights sum to 1).
        // eslint-disable-next-line no-restricted-syntax
        for (let frameIndex = 0; frameIndex < frameCount; frameIndex += 1) {
            const inputStart = frameIndex * analysisHop;
            const outputStart = frameIndex * OVERLAP_SIZE;

            // eslint-disable-next-line no-restricted-syntax
            for (let sampleIndex = 0; sampleIndex < FRAME_SIZE; sampleIndex += 1) {
                const weight = HANN_WINDOW[sampleIndex] ?? 0;
                const contribution = (combined[inputStart + sampleIndex] ?? 0) * weight;
                const targetIndex = outputStart + sampleIndex;

                if (targetIndex < emitLength) {
                    output[targetIndex] = (output[targetIndex] ?? 0) + contribution;
                } else {
                    const tailIndex = targetIndex - emitLength;

                    nextTail[tailIndex] = (nextTail[tailIndex] ?? 0) + contribution;
                }
            }
        }

        this.overlapTail = nextTail;
        this.hasOverlapTail = true;

        return output;
    }

    reset(): void {
        this.inputRemainder = new Float32Array(0);
        this.overlapTail = new Float32Array(OVERLAP_SIZE);
        this.hasOverlapTail = false;
    }
}

// One-shot helper for unit tests and single-buffer scaling.
function timeScalePcm(samples: Float32Array, rawSpeed: number): Float32Array {
    const scaler = new PcmTimeScaler();

    return scaler.process(samples, rawSpeed);
}

export { OUTPUT_SAMPLE_RATE, PcmTimeScaler, computeAudioLevel, pcm16LeToFloat32, timeScalePcm };
