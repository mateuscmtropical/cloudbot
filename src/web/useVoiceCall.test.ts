// @vitest-environment happy-dom
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { VoiceCallAudioEngine, VoiceCallSocketLike } from './useVoiceCall.ts';
import { formatCallDuration, useVoiceCall } from './useVoiceCall.ts';

class FakeCallSocket implements VoiceCallSocketLike {
    readyState = 0;
    binaryType: BinaryType = 'blob';
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    readonly sent: Array<string | ArrayBuffer> = [];
    isClosed = false;

    triggerOpen(): void {
        this.readyState = 1;
        this.onopen?.(new Event('open'));
    }

    triggerJson(payload: unknown): void {
        const event = new MessageEvent('message', { data: JSON.stringify(payload) });

        this.onmessage?.(event);
    }

    triggerBinary(buffer: ArrayBuffer): void {
        const event = new MessageEvent('message', { data: buffer });

        this.onmessage?.(event);
    }

    send(data: string | ArrayBuffer): void {
        this.sent.push(data);
    }

    close(): void {
        this.readyState = 3;
        this.isClosed = true;
    }
}

describe('useVoiceCall', () => {
    const fetchMock = vi.fn<typeof fetch>();

    beforeEach(() => {
        fetchMock.mockReset();
        vi.stubGlobal('fetch', fetchMock);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('formats elapsed call duration as minutes and padded seconds', () => {
        expect(formatCallDuration(0))
            .toBe('0:00');
        expect(formatCallDuration(30))
            .toBe('0:30');
        expect(formatCallDuration(125))
            .toBe('2:05');
    });

    it('opens the key setup modal when starting a call without a configured Gemini key', async () => {
        fetchMock.mockImplementation(() => Promise.resolve(new Response(JSON.stringify({
            hasApiKey: false,
            keySource: 'none',
            canManageKey: true,
            model: 'gemini-live-1',
            settings: { voice: 'Kore', speed: 1, language: 'auto' },
        }), { status: 200 })));

        const createSocket = vi.fn();
        const { result } = renderHook(() => useVoiceCall({
            botId: 'bot-1',
            botName: 'CloudBot',
            createSocket,
        }));

        await act(async () => {
            await result.current.startCall();
        });

        expect(result.current.isKeySetupOpen)
            .toBe(true);
        expect(result.current.status)
            .toBe('idle');
        expect(createSocket)
            .not.toHaveBeenCalled();
    });

    it('starts a call, switches voice/speed/language mid-call, handles approvals, and hangs up cleanly', async () => {
        fetchMock.mockImplementation((input) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

            if (url.endsWith('/api/voice/live/config')) {
                return Promise.resolve(new Response(JSON.stringify({
                    hasApiKey: true,
                    keySource: 'voice',
                    canManageKey: true,
                    model: 'gemini-live-1',
                    settings: { voice: 'Kore', speed: 1, language: 'auto' },
                }), { status: 200 }));
            }

            if (url.endsWith('/api/voice/live/settings')) {
                return Promise.resolve(new Response(JSON.stringify({
                    settings: { voice: 'Aoede', speed: 1.5, language: 'pt-BR' },
                }), { status: 200 }));
            }

            return Promise.resolve(new Response('{}', { status: 200 }));
        });

        let latestSocket: FakeCallSocket | undefined;
        const fakeAudio: VoiceCallAudioEngine = {
            start: vi.fn(() => Promise.resolve()),
            setSpeed: vi.fn(),
            setMuted: vi.fn(),
            enqueuePcm24k: vi.fn(),
            interruptPlayback: vi.fn(),
            stop: vi.fn(),
        };

        const { result } = renderHook(() => useVoiceCall({
            botId: 'bot-1',
            botName: 'CloudBot',
            createAudio: () => fakeAudio,
            createSocket: () => {
                latestSocket = new FakeCallSocket();

                return latestSocket;
            },
        }));

        await act(async () => {
            await result.current.startCall();
        });

        expect(result.current.status)
            .toBe('connecting');
        expect(latestSocket)
            .toBeDefined();

        act(() => {
            latestSocket?.triggerOpen();
        });

        expect(latestSocket?.sent[0])
            .toBe(JSON.stringify({ type: 'start', botId: 'bot-1', voice: 'Kore', language: 'auto' }));

        act(() => {
            latestSocket?.triggerJson({ type: 'ready', voice: 'Kore', language: 'auto', botName: 'CloudBot' });
        });

        expect(result.current.status)
            .toBe('active');

        const incomingAudio = new ArrayBuffer(16);

        act(() => {
            latestSocket?.triggerBinary(incomingAudio);
        });

        expect(fakeAudio.enqueuePcm24k)
            .toHaveBeenCalledWith(incomingAudio);

        act(() => {
            result.current.toggleMute();
            result.current.setVoice('Aoede');
            result.current.setSpeed(1.5);
            result.current.setLanguage('pt-BR');
        });

        expect(result.current.isMuted)
            .toBe(true);
        expect(fakeAudio.setMuted)
            .toHaveBeenCalledWith(true);
        expect(fakeAudio.setSpeed)
            .toHaveBeenCalledWith(1.5);
        expect(latestSocket?.sent)
            .toContain(JSON.stringify({ type: 'updateConfig', voice: 'Aoede' }));
        expect(latestSocket?.sent)
            .toContain(JSON.stringify({ type: 'updateConfig', language: 'pt-BR' }));

        act(() => {
            latestSocket?.triggerJson({ type: 'botActivity', state: 'approvalRequired', summary: 'Delete file' });
            latestSocket?.triggerJson({ type: 'interrupted' });
        });

        expect(result.current.botActivity)
            .toBe('approvalRequired');
        expect(result.current.approvalSummary)
            .toBe('Delete file');
        expect(fakeAudio.interruptPlayback)
            .toHaveBeenCalled();

        act(() => {
            result.current.endCall();
        });

        await waitFor(() => {
            expect(result.current.status)
                .toBe('idle');
        });
        expect(fakeAudio.stop)
            .toHaveBeenCalled();
        expect(latestSocket?.isClosed)
            .toBe(true);
    });

    it('updates non-final user and assistant captions in place without duplicating turns', async () => {
        fetchMock.mockImplementation(() => Promise.resolve(new Response(JSON.stringify({
            hasApiKey: true,
            keySource: 'voice',
            canManageKey: true,
            model: 'gemini-live-1',
            settings: { voice: 'Kore', speed: 1, language: 'auto' },
        }), { status: 200 })));

        let latestSocket: FakeCallSocket | undefined;
        const fakeAudio: VoiceCallAudioEngine = {
            start: vi.fn(() => Promise.resolve()),
            setSpeed: vi.fn(),
            setMuted: vi.fn(),
            enqueuePcm24k: vi.fn(),
            interruptPlayback: vi.fn(),
            stop: vi.fn(),
        };

        const { result } = renderHook(() => useVoiceCall({
            botId: 'bot-1',
            botName: 'CloudBot',
            createAudio: () => fakeAudio,
            createSocket: () => {
                latestSocket = new FakeCallSocket();

                return latestSocket;
            },
        }));

        await act(async () => {
            await result.current.startCall();
        });

        act(() => {
            latestSocket?.triggerOpen();
            latestSocket?.triggerJson({ type: 'ready', voice: 'Kore', language: 'auto', botName: 'CloudBot' });
            latestSocket?.triggerJson({ type: 'transcript', speaker: 'user', text: 'Hello', isFinal: false });
            latestSocket?.triggerJson({ type: 'transcript', speaker: 'assistant', text: 'Hi there!', isFinal: false });
            latestSocket?.triggerJson({ type: 'transcript', speaker: 'user', text: 'Hello', isFinal: true });
            latestSocket?.triggerJson({ type: 'transcript', speaker: 'assistant', text: 'Hi there!', isFinal: true });
        });

        expect(result.current.captions)
            .toHaveLength(2);
        expect(result.current.captions.map(entry => ({ speaker: entry.speaker, text: entry.text, isFinal: entry.isFinal })))
            .toEqual([
                { speaker: 'user', text: 'Hello', isFinal: true },
                { speaker: 'assistant', text: 'Hi there!', isFinal: true },
            ]);
    });
});
