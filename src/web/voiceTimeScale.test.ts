import { describe, expect, it } from 'vitest';

import { PcmTimeScaler, computeAudioLevel, pcm16LeToFloat32, timeScalePcm } from './voiceTimeScale.ts';

function makeSineWave(sampleCount: number, amplitude = 0.5): Float32Array {
    const samples = new Float32Array(sampleCount);

    // Deterministic synthetic waveform for DSP unit testing.
    // eslint-disable-next-line no-restricted-syntax
    for (let index = 0; index < sampleCount; index += 1) {
        samples[index] = amplitude * Math.sin((2 * Math.PI * 220 * index) / 24_000);
    }

    return samples;
}

describe('voiceTimeScale', () => {
    it('decodes little-endian signed 16-bit PCM into normalized Float32 samples', () => {
        const buffer = new ArrayBuffer(6);
        const view = new DataView(buffer);

        view.setInt16(0, 0, true);
        view.setInt16(2, 16_384, true);
        view.setInt16(4, -32_768, true);

        const decoded = pcm16LeToFloat32(buffer);

        expect(decoded[0])
            .toBeCloseTo(0, 5);
        expect(decoded[1])
            .toBeCloseTo(0.5, 5);
        expect(decoded[2])
            .toBeCloseTo(-1, 5);
    });

    it('computes bounded audio levels for silent and active buffers', () => {
        expect(computeAudioLevel(new Float32Array(0)))
            .toBe(0);
        expect(computeAudioLevel(new Float32Array(256)))
            .toBe(0);

        const loud = makeSineWave(1024, 0.4);
        const level = computeAudioLevel(loud);

        expect(level)
            .toBeGreaterThan(0.5);
        expect(level)
            .toBeLessThanOrEqual(1);
    });

    it('returns the original buffer untouched at 1x speed', () => {
        const input = makeSineWave(2400);

        expect(timeScalePcm(input, 1))
            .toBe(input);
    });

    it('shortens audio above 1x and lengthens audio below 1x with finite samples', () => {
        const input = makeSineWave(4800);
        const faster = timeScalePcm(input, 1.5);
        const slower = timeScalePcm(input, 0.75);

        expect(faster.length)
            .toBeLessThan(input.length);
        expect(slower.length)
            .toBeGreaterThan(input.length);
        expect(Array.from(faster)
            .every(sample => Number.isFinite(sample) && Math.abs(sample) <= 1))
            .toBe(true);
        expect(Array.from(slower)
            .every(sample => Number.isFinite(sample) && Math.abs(sample) <= 1))
            .toBe(true);
    });

    it('preserves audio across small streamed chunks at non-1x speeds without dropping trailing samples', () => {
        const scaler = new PcmTimeScaler();
        const chunk = makeSineWave(1024);
        const outputs = Array.from({ length: 10 }, () => scaler.process(chunk, 0.75));
        const totalOut = outputs.reduce((sum, part) => sum + part.length, 0);
        const totalIn = chunk.length * 10;

        // 0.75x should expand duration by roughly 4/3 (~1.33x), never shrink below input length.
        expect(totalOut)
            .toBeGreaterThan(totalIn * 1.2);
        expect(totalOut)
            .toBeLessThan(totalIn * 1.45);
    });
});
