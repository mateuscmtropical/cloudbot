import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import type { VoiceCallServerMessage } from '../../shared/voiceCallTypes.ts';
import { GeminiLiveSession } from './GeminiLiveSession.ts';
import type { GeminiUpstreamSocket } from './GeminiLiveSession.ts';
import type { VoiceCallBotResult } from './VoiceCallBotBridge.ts';

class FakeUpstreamSocket extends EventEmitter implements GeminiUpstreamSocket {
    readyState = 0;
    readonly sent: string[] = [];
    readonly url: string;
    closedCode: number | undefined;

    constructor(url: string) {
        super();
        this.url = url;
    }

    open(): void {
        this.readyState = 1;
        this.emit('open');
    }

    receiveJson(payload: unknown): void {
        this.emit('message', JSON.stringify(payload));
    }

    send(data: string): void {
        this.sent.push(data);
    }

    close(code = 1000, reason = ''): void {
        if (this.readyState === 3) {
            return;
        }

        this.readyState = 3;
        this.closedCode = code;
        this.emit('close', code, Buffer.from(reason));
    }

    failAndClose(code: number, reason: string): void {
        this.readyState = 3;
        this.emit('error', new Error(`failed on ${this.url}`));
        this.emit('close', code, Buffer.from(reason));
    }
}

describe('GeminiLiveSession', () => {
    it('sends setup for gemini-live-1, streams PCM audio bidirectionally, and handles barge-in', () => {
        const sockets: FakeUpstreamSocket[] = [];
        const serverMessages: VoiceCallServerMessage[] = [];
        const audioOut: Buffer[] = [];
        const session = new GeminiLiveSession({
            apiKey: 'secret-test-api-key',
            bot: { botId: 'bot-1', botName: 'Atlas', botTitle: 'Coworker' },
            voice: 'Kore',
            language: 'pt-BR',
            botBridge: {
                askBot: vi.fn(),
                checkBotStatus: vi.fn(),
            },
            onMessage: message => serverMessages.push(message),
            onAudio: chunk => audioOut.push(chunk),
            onClosed: vi.fn(),
            createUpstreamSocket: (url) => {
                const socket = new FakeUpstreamSocket(url);

                sockets.push(socket);

                return socket;
            },
        });

        session.start();

        const firstSocket = sockets[0]!;

        expect(firstSocket.url)
            .toContain('key=secret-test-api-key');

        const earlyPcm = Buffer.from([1, 2, 3, 4]);

        session.sendAudioChunk(earlyPcm);
        firstSocket.open();

        const setupMessage = JSON.parse(firstSocket.sent[0]!) as {
            setup: {
                model: string;
                generationConfig: {
                    responseModalities: string[];
                    speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: string } } };
                };
                systemInstruction: { parts: Array<{ text: string }> };
                tools: Array<{ functionDeclarations: Array<{ name: string }> }>;
            };
        };

        expect(setupMessage.setup.model)
            .toBe('models/gemini-live-1');
        expect(setupMessage.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName)
            .toBe('Kore');
        expect(setupMessage.setup.systemInstruction.parts[0]?.text)
            .toContain('Portuguese (Brazil)');
        expect(setupMessage.setup.systemInstruction.parts[0]?.text)
            .toContain('You are "Atlas"');
        expect(setupMessage.setup.systemInstruction.parts[0]?.text)
            .toContain('Always speak in first person as Atlas');
        expect(setupMessage.setup.systemInstruction.parts[0]?.text)
            .not.toContain('live voice interface for');
        expect(setupMessage.setup.tools[0]?.functionDeclarations.map(tool => tool.name))
            .toEqual(['ask_bot', 'check_bot_status']);

        firstSocket.receiveJson({ setupComplete: {} });

        expect(serverMessages)
            .toContainEqual({ type: 'ready', voice: 'Kore', language: 'pt-BR', botName: 'Atlas' });

        // Buffered audio chunk flushed right after setupComplete.
        expect(firstSocket.sent)
            .toHaveLength(2);
        expect(JSON.parse(firstSocket.sent[1]!))
            .toEqual({
                realtimeInput: {
                    audio: {
                        mimeType: 'audio/pcm;rate=16000',
                        data: earlyPcm.toString('base64'),
                    },
                },
            });

        const replyPcm = Buffer.from([10, 20, 30, 40]);

        firstSocket.receiveJson({
            serverContent: {
                modelTurn: {
                    parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: replyPcm.toString('base64') } }],
                },
                interrupted: true,
                turnComplete: true,
            },
        });

        expect(audioOut)
            .toEqual([replyPcm]);
        expect(serverMessages)
            .toContainEqual({ type: 'interrupted' });
        expect(serverMessages)
            .toContainEqual({ type: 'turnComplete' });

        session.close();
    });

    it('switches voice mid-call using sessionResumption and falls back to in-call transcript replay if rejected', () => {
        const sockets: FakeUpstreamSocket[] = [];
        const serverMessages: VoiceCallServerMessage[] = [];
        const session = new GeminiLiveSession({
            apiKey: 'secret-test-api-key',
            bot: { botId: 'bot-1', botName: 'Atlas', botTitle: 'Coworker' },
            voice: 'Kore',
            language: 'auto',
            botBridge: {
                askBot: vi.fn(),
                checkBotStatus: vi.fn(),
            },
            onMessage: message => serverMessages.push(message),
            onAudio: vi.fn(),
            onClosed: vi.fn(),
            createUpstreamSocket: (url) => {
                const socket = new FakeUpstreamSocket(url);

                sockets.push(socket);

                return socket;
            },
        });

        session.start();
        sockets[0]!.open();
        sockets[0]!.receiveJson({ setupComplete: {} });
        sockets[0]!.receiveJson({ sessionResumptionUpdate: { newHandle: 'handle-abc', resumable: true } });
        sockets[0]!.receiveJson({
            serverContent: {
                inputTranscription: { text: 'Hello Atlas' },
                outputTranscription: { text: 'Hi! How can I help?' },
                turnComplete: true,
            },
        });

        // Switch voice mid-call to Aoede.
        session.updateConfig({ voice: 'Aoede' });

        expect(serverMessages)
            .toContainEqual({ type: 'reconnecting', reason: 'voiceChange', voice: 'Aoede', language: 'auto' });
        expect(sockets)
            .toHaveLength(2);

        const resumedSocket = sockets[1]!;

        resumedSocket.open();

        const resumedSetup = JSON.parse(resumedSocket.sent[0]!) as {
            setup: {
                generationConfig: { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: string } } } };
                sessionResumption: { handle?: string };
            };
        };

        expect(resumedSetup.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName)
            .toBe('Aoede');
        expect(resumedSetup.setup.sessionResumption.handle)
            .toBe('handle-abc');

        // Simulate Gemini rejecting resumed handle when speechConfig changed (close 1007 before setupComplete).
        resumedSocket.failAndClose(1007, 'speechConfig cannot change on resumed session');

        expect(sockets)
            .toHaveLength(3);

        const fallbackSocket = sockets[2]!;

        fallbackSocket.open();

        const fallbackSetup = JSON.parse(fallbackSocket.sent[0]!) as {
            setup: { sessionResumption: { handle?: string } };
        };

        expect(fallbackSetup.setup.sessionResumption.handle)
            .toBeUndefined();

        fallbackSocket.receiveJson({ setupComplete: {} });

        // Replays only the spoken turns from this call (not past chat history or memory).
        expect(JSON.parse(fallbackSocket.sent[1]!))
            .toEqual({
                clientContent: {
                    turns: [
                        { role: 'user', parts: [{ text: 'Hello Atlas' }] },
                        { role: 'model', parts: [{ text: 'Hi! How can I help?' }] },
                    ],
                    turnComplete: false,
                },
            });
        expect(serverMessages)
            .toContainEqual({ type: 'ready', voice: 'Aoede', language: 'auto', botName: 'Atlas' });

        session.close();
    });

    it('executes ask_bot tool calls on the server and reports approval_required without leaking the API key', async () => {
        const sockets: FakeUpstreamSocket[] = [];
        const serverMessages: VoiceCallServerMessage[] = [];
        const askBot = vi.fn((): Promise<VoiceCallBotResult> => Promise.resolve({
            status: 'approval_required',
            summary: 'Send email to client',
            message: 'Approval card posted in chat.',
        }));
        const session = new GeminiLiveSession({
            apiKey: 'secret-super-sensitive-key',
            bot: { botId: 'bot-1', botName: 'Atlas', botTitle: 'Coworker' },
            actingName: 'Mateus',
            voice: 'Leda',
            language: 'auto',
            botBridge: {
                askBot,
                checkBotStatus: vi.fn(),
            },
            onMessage: message => serverMessages.push(message),
            onAudio: vi.fn(),
            onClosed: vi.fn(),
            createUpstreamSocket: (url) => {
                const socket = new FakeUpstreamSocket(url);

                sockets.push(socket);

                return socket;
            },
        });

        session.start();
        sockets[0]!.open();
        sockets[0]!.receiveJson({ setupComplete: {} });
        sockets[0]!.receiveJson({
            toolCall: {
                functionCalls: [{
                    id: 'call-99',
                    name: 'ask_bot',
                    args: { request: 'Send email to client' },
                }],
            },
        });

        await vi.waitFor(() => {
            expect(sockets[0]!.sent)
                .toHaveLength(2);
        });

        expect(askBot)
            .toHaveBeenCalledWith('bot-1', 'Send email to client', 'Mateus', expect.any(AbortSignal));
        expect(serverMessages)
            .toContainEqual({ type: 'botActivity', state: 'working' });
        expect(serverMessages)
            .toContainEqual({ type: 'botActivity', state: 'approvalRequired', summary: 'Send email to client' });
        expect(JSON.parse(sockets[0]!.sent[1]!))
            .toEqual({
                toolResponse: {
                    functionResponses: [{
                        id: 'call-99',
                        name: 'ask_bot',
                        response: {
                            status: 'approval_required',
                            summary: 'Send email to client',
                            message: 'Approval card posted in chat.',
                        },
                    }],
                },
            });

        // Upstream close must never leak the API key to the client.
        sockets[0]!.failAndClose(1008, 'API key invalid');

        const serializedMessages = JSON.stringify(serverMessages);

        expect(serializedMessages)
            .not.toContain('secret-super-sensitive-key');
        expect(serverMessages)
            .toContainEqual(expect.objectContaining({ type: 'error', code: 'invalidKey' }));
    });

    it('falls back on 1008 handle rejection, reports inactivity cleanly, and resets botActivity on toolCallCancellation', () => {
        const sockets: FakeUpstreamSocket[] = [];
        const serverMessages: VoiceCallServerMessage[] = [];
        let abortSignalSeen: AbortSignal | undefined;
        const askBot = vi.fn((_botId: string, _req: string, _author: string | undefined, signal: AbortSignal) => {
            abortSignalSeen = signal;

            return new Promise<VoiceCallBotResult>(() => undefined);
        });
        const session = new GeminiLiveSession({
            apiKey: 'secret-test-key',
            bot: { botId: 'bot-1', botName: 'Atlas', botTitle: 'Coworker' },
            voice: 'Kore',
            language: 'auto',
            botBridge: { askBot, checkBotStatus: vi.fn() },
            onMessage: message => serverMessages.push(message),
            onAudio: vi.fn(),
            onClosed: vi.fn(),
            createUpstreamSocket: (url) => {
                const socket = new FakeUpstreamSocket(url);

                sockets.push(socket);

                return socket;
            },
        });

        session.start();
        sockets[0]!.open();
        sockets[0]!.receiveJson({ setupComplete: {} });
        sockets[0]!.receiveJson({ sessionResumptionUpdate: { newHandle: 'expired-handle', resumable: true } });

        // Start a tool call and cancel it via barge-in.
        sockets[0]!.receiveJson({
            toolCall: { functionCalls: [{ id: 'call-cancel', name: 'ask_bot', args: { request: 'Check files' } }] },
        });
        expect(serverMessages.at(-1))
            .toEqual({ type: 'botActivity', state: 'working' });

        sockets[0]!.receiveJson({ toolCallCancellation: { ids: ['call-cancel'] } });
        expect(abortSignalSeen?.aborted)
            .toBe(true);
        expect(serverMessages.at(-1))
            .toEqual({ type: 'botActivity', state: 'idle' });

        // Voice switch rejected with 1008 expired handle must still fall back to fresh session.
        session.updateConfig({ voice: 'Leda' });
        sockets[1]!.open();
        sockets[1]!.failAndClose(1008, 'Session handle not found');

        expect(sockets)
            .toHaveLength(3);
        sockets[2]!.open();
        sockets[2]!.receiveJson({ setupComplete: {} });
        expect(serverMessages)
            .toContainEqual({ type: 'ready', voice: 'Leda', language: 'auto', botName: 'Atlas' });

        // Inactivity close with 1008 must NOT falsely report invalidKey.
        sockets[2]!.failAndClose(1008, 'Session closed due to client inactivity.');
        expect(serverMessages.at(-1))
            .toMatchObject({ type: 'error', code: 'upstreamError', recoverable: true });
    });
});
