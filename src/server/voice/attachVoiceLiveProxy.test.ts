import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { WebSocket, WebSocketServer } from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { VoiceCallServerMessage } from '../../shared/voiceCallTypes.ts';
import { SetupAccess } from '../access/SetupAccess.ts';
import { attachSessionSocket } from '../desktop/attachVncProxy.ts';
import { openDatabase } from '../store/openDatabase.ts';
import type { OpenedDatabase } from '../store/openDatabase.ts';
import { SettingsStore } from '../store/SettingsStore.ts';
import { Vault } from '../vault/Vault.ts';
import type { VoiceCallBotBridge } from './VoiceCallBotBridge.ts';
import { attachVoiceLiveProxy, VOICE_LIVE_PATH } from './attachVoiceLiveProxy.ts';
import { VoiceCallConfig } from './VoiceCallConfig.ts';

function listenOnFreePort(server: Server): Promise<number> {
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            resolve((server.address() as AddressInfo).port);
        });
    });
}

function waitForStatus(webSocket: WebSocket): Promise<number> {
    return new Promise((resolve, reject) => {
        webSocket.on('unexpected-response', (_request, response) => {
            resolve(response.statusCode ?? 0);
        });
        webSocket.on('open', () => {
            resolve(101);
        });
        webSocket.on('error', reject);
    });
}

describe('attachVoiceLiveProxy', () => {
    let tempDir: string;
    let opened: OpenedDatabase;
    let access: SetupAccess;
    let vault: Vault;
    let config: VoiceCallConfig;
    let httpServer: Server;
    let httpPort: number;
    let mockUpstreamServer: WebSocketServer;
    let mockUpstreamPort: number;
    let sessionToken: string;
    let receivedUpstreamMessages: Array<Record<string, unknown>>;
    let askBotMock: VoiceCallBotBridge['askBot'];

    beforeEach(async () => {
        tempDir = mkdtempSync(join(tmpdir(), 'cloudbot-voice-proxy-'));
        vault = new Vault(tempDir);
        opened = await openDatabase(':memory:');
        const settings = new SettingsStore(opened.db);

        access = new SetupAccess(settings);
        config = new VoiceCallConfig({ vault, settings, checkApiKey: () => Promise.resolve(200) });
        receivedUpstreamMessages = [];
        askBotMock = vi.fn<VoiceCallBotBridge['askBot']>(() => Promise.resolve({ status: 'completed', reply: 'Done from bot.' }));

        mockUpstreamServer = new WebSocketServer({ port: 0, host: '127.0.0.1' });
        mockUpstreamPort = await new Promise<number>((resolve) => {
            mockUpstreamServer.once('listening', () => {
                resolve((mockUpstreamServer.address() as AddressInfo).port);
            });
        });

        mockUpstreamServer.on('connection', (upstreamSocket) => {
            upstreamSocket.on('message', (data: Buffer) => {
                const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;

                receivedUpstreamMessages.push(parsed);

                if (Object.hasOwn(parsed, 'setup')) {
                    upstreamSocket.send(JSON.stringify({ setupComplete: {} }));

                    return;
                }

                if (Object.hasOwn(parsed, 'realtimeInput')) {
                    const replyAudio = Buffer.from([9, 8, 7, 6]);

                    upstreamSocket.send(JSON.stringify({
                        serverContent: {
                            modelTurn: {
                                parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: replyAudio.toString('base64') } }],
                            },
                            turnComplete: true,
                        },
                    }));
                }
            });
        });

        httpServer = createServer();
        attachSessionSocket({
            server: httpServer,
            access,
            path: '/api/test/coexist',
            accept: (socket) => {
                socket.send('coexist-ok');
            },
        });
        attachVoiceLiveProxy({
            server: httpServer,
            access,
            config,
            botBridge: {
                getBotIdentity: (botId: string) => Promise.resolve(
                    botId === 'bot-1' ? { botId: 'bot-1', botName: 'CloudBot', botTitle: 'Assistant' } : undefined,
                ),
                askBot: askBotMock,
                checkBotStatus: () => Promise.resolve({ status: 'completed', reply: 'Idle' }),
            },
            upstreamBaseUrl: `ws://127.0.0.1:${String(mockUpstreamPort)}`,
        });
        httpPort = await listenOnFreePort(httpServer);

        const code = await access.issueSetupCode();
        const redeemed = await access.redeemSetupCode(code);

        if (redeemed === undefined) {
            throw new Error('Could not issue session token.');
        }

        sessionToken = redeemed;
    });

    afterEach(async () => {
        httpServer.closeAllConnections();
        httpServer.close();
        await new Promise<void>((resolve) => {
            mockUpstreamServer.close(() => {
                resolve();
            });
        });
        opened.close();
        rmSync(tempDir, { recursive: true, force: true });
    });

    it('enforces session cookie, origin check, 404 on unknown paths, and coexists with other session sockets', async () => {
        const origin = `http://127.0.0.1:${String(httpPort)}`;
        const cookie = `__Host-cloudbot_session=${sessionToken}`;

        const noCookie = new WebSocket(`ws://127.0.0.1:${String(httpPort)}${VOICE_LIVE_PATH}`, { headers: { origin } });
        const wrongOrigin = new WebSocket(`ws://127.0.0.1:${String(httpPort)}${VOICE_LIVE_PATH}`, {
            headers: { cookie, origin: 'http://evil.example.com' },
        });
        const unknownPath = new WebSocket(`ws://127.0.0.1:${String(httpPort)}/api/unknown`, {
            headers: { cookie, origin },
        });
        const siblingSocket = new WebSocket(`ws://127.0.0.1:${String(httpPort)}/api/test/coexist`, {
            headers: { cookie, origin },
        });

        const siblingMessage = new Promise<string>((resolve) => {
            siblingSocket.once('message', (data: Buffer) => {
                resolve(data.toString('utf8'));
            });
        });

        expect(await waitForStatus(noCookie))
            .toBe(401);
        expect(await waitForStatus(wrongOrigin))
            .toBe(403);
        expect(await waitForStatus(unknownPath))
            .toBe(404);
        expect(await siblingMessage)
            .toBe('coexist-ok');

        siblingSocket.close();
    });

    it('reports missingKey when no Gemini key is saved in the vault', async () => {
        const origin = `http://127.0.0.1:${String(httpPort)}`;
        const client = new WebSocket(`ws://127.0.0.1:${String(httpPort)}${VOICE_LIVE_PATH}`, {
            headers: { cookie: `__Host-cloudbot_session=${sessionToken}`, origin },
        });

        const received = new Promise<VoiceCallServerMessage>((resolve) => {
            client.once('message', (data: Buffer) => {
                resolve(JSON.parse(data.toString('utf8')) as VoiceCallServerMessage);
            });
        });

        await new Promise<void>((resolve) => {
            client.once('open', resolve);
        });
        client.send(JSON.stringify({ type: 'start', botId: 'bot-1' }));

        expect(await received)
            .toMatchObject({ type: 'error', code: 'missingKey' });
    });

    it('proxies live voice audio and mid-call voice switching with the key kept on the server', async () => {
        vault.set('GEMINI_VOICE_API_KEY', 'fake-live-key');

        const origin = `http://127.0.0.1:${String(httpPort)}`;
        const client = new WebSocket(`ws://127.0.0.1:${String(httpPort)}${VOICE_LIVE_PATH}`, {
            headers: { cookie: `__Host-cloudbot_session=${sessionToken}`, origin },
        });
        const jsonMessages: VoiceCallServerMessage[] = [];
        const binaryChunks: Buffer[] = [];

        client.on('message', (data: Buffer, isBinary: boolean) => {
            if (isBinary) {
                binaryChunks.push(Buffer.from(data));

                return;
            }

            jsonMessages.push(JSON.parse(data.toString('utf8')) as VoiceCallServerMessage);
        });

        await new Promise<void>((resolve) => {
            client.once('open', resolve);
        });

        client.send(JSON.stringify({ type: 'start', botId: 'bot-1', voice: 'Kore', language: 'pt-BR' }));

        await vi.waitFor(() => {
            expect(jsonMessages)
                .toContainEqual({ type: 'ready', voice: 'Kore', language: 'pt-BR', botName: 'CloudBot' });
        });

        // Send raw PCM16 binary frame and receive raw PCM24 binary audio back.
        client.send(Buffer.from([1, 2, 3, 4]));

        await vi.waitFor(() => {
            expect(binaryChunks)
                .toEqual([Buffer.from([9, 8, 7, 6])]);
        });

        // Switch voice mid-call to Leda.
        client.send(JSON.stringify({ type: 'updateConfig', voice: 'Leda' }));

        await vi.waitFor(() => {
            expect(jsonMessages)
                .toContainEqual({ type: 'ready', voice: 'Leda', language: 'pt-BR', botName: 'CloudBot' });
        });

        expect(JSON.stringify(jsonMessages))
            .not.toContain('fake-live-key');
        expect(receivedUpstreamMessages.filter(message => Object.hasOwn(message, 'setup')))
            .toHaveLength(2);

        client.send(JSON.stringify({ type: 'end' }));
        await new Promise<void>((resolve) => {
            client.once('close', () => {
                resolve();
            });
        });
    });
});
