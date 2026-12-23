import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDatabase } from '../store/openDatabase.ts';
import type { OpenedDatabase } from '../store/openDatabase.ts';
import { ConnectedAppStore } from '../store/ConnectedAppStore.ts';
import { AppProxy } from './AppProxy.ts';
import { ConnectedApps } from './ConnectedApps.ts';

// A real MCP server on this machine, reached through the real app proxy.
function answer(message: { id?: number; method: string; params?: Record<string, unknown> }): unknown {
    if (message.method === 'initialize') {
        return { result: { protocolVersion: '2025-06-18' } };
    }

    if (message.method === 'tools/list') {
        return message.params?.cursor === 'next' ? { result: { tools: [{ name: 'second' }] } } : { result: { tools: [{ name: 'first', description: 'One' }], nextCursor: 'next' } };
    }

    if (message.params?.name === 'broken') {
        return { error: { code: -1, message: 'No such file.' } };
    }

    const text = message.params?.name === 'long' ? 'x'.repeat(200_000) : JSON.stringify(message.params?.arguments);

    return { result: { content: [{ type: 'text', text }] } };
}

describe('using a connected app', () => {
    let upstream: Server;
    let proxy: AppProxy;
    let opened: OpenedDatabase;
    let store: ConnectedAppStore;
    let apps: ConnectedApps;
    let url: string;

    beforeEach(async () => {
        upstream = createServer((request, response) => {
            const chunks: Buffer[] = [];

            request.on('data', (chunk: Buffer) => {
                chunks.push(chunk);
            });
            request.on('end', () => {
                const text = Buffer.concat(chunks)
                    .toString('utf8');
                const message = JSON.parse(text) as { id?: number; method: string; params?: Record<string, unknown> };

                if (message.id === undefined) {
                    response.writeHead(202);
                    response.end();

                    return;
                }

                const reply = JSON.stringify({ jsonrpc: '2.0', id: message.id, ...answer(message) as object });

                response.writeHead(200, { 'content-type': 'text/event-stream' });
                response.end(`event: message\ndata: ${reply}\n\n`);
            });
        });
        await new Promise<void>((resolve) => {
            upstream.listen(0, '127.0.0.1', resolve);
        });
        const { port } = upstream.address() as AddressInfo;

        url = `http://127.0.0.1:${String(port)}/mcp`;
        proxy = new AppProxy({ checkUpstream: () => Promise.resolve(['127.0.0.1']) });
        await proxy.start();
        opened = await openDatabase(':memory:');
        store = new ConnectedAppStore(opened.db, { now: () => 1000 });
        apps = new ConnectedApps({ store, secrets: { read: () => undefined, remove: () => undefined }, proxy, allowedHosts: () => Promise.resolve([]) });
    });

    afterEach(async () => {
        await proxy.close();
        upstream.close();
        opened.close();
    });

    async function connectDrive(): Promise<void> {
        await store.save({ name: 'drive', url, status: 'connected', toolCount: 2, problem: undefined, secretName: undefined, secretBotId: undefined });
        await apps.start();
    }

    it('reaches an app that was connected a moment ago', async () => {
        await expect(apps.listTools('drive')).rejects.toThrow('No app is connected.');

        await connectDrive();

        const tools = await apps.listTools('drive');

        expect(tools.map(tool => tool.name))
            .toEqual(['first', 'second']);
        expect(await apps.callTool('drive', 'first', { query: 'projects' }))
            .toEqual({ content: [{ type: 'text', text: '{"query":"projects"}' }], isError: false });
    });

    it('names the connected apps when the name is wrong', async () => {
        await connectDrive();

        await expect(apps.callTool('dropbox', 'first', {})).rejects.toThrow('Connected apps: drive.');
    });

    it('gives the error of the app to the bot, and cuts a very long answer', async () => {
        await connectDrive();

        expect(await apps.callTool('drive', 'broken', {}))
            .toEqual({ content: [{ type: 'text', text: 'No such file.' }], isError: true });

        const long = await apps.callTool('drive', 'long', {});

        expect(JSON.stringify(long).length)
            .toBeLessThan(101_000);
    });
});
