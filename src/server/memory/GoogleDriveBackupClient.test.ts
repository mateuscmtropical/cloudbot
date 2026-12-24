import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ConnectedAppSummary } from '../../shared/connectedApps.ts';
import { GOOGLE_APPS } from '../../shared/googleApps.ts';
import {
    DRIVE_AUTH_EXPIRED_STATUS_WARNING,
    DRIVE_NOT_CONNECTED_STATUS_WARNING,
    GoogleDriveBackupClient,
    buildDriveBackupFolderPath,
    formatDriveDateFolder,
} from './GoogleDriveBackupClient.ts';
import type { DriveFetchFunction } from './GoogleDriveBackupClient.ts';
import { computeBufferMd5 } from './memoryBackupArchive.ts';

const GOOGLE_DRIVE_URL = GOOGLE_APPS.find(app => app.serverName === 'google-drive')!.url;

function connectedDriveApp(status: ConnectedAppSummary['status'] = 'connected'): ConnectedAppSummary {
    return {
        id: 'app-drive',
        name: 'google-drive',
        url: GOOGLE_DRIVE_URL,
        status,
        toolCount: 5,
    };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json', ...headers },
    });
}

describe('GoogleDriveBackupClient', () => {
    let tempDir: string;

    beforeEach(async () => {
        tempDir = await mkdtemp(join(tmpdir(), 'cloudbot-drive-backup-'));
    });

    afterEach(async () => {
        await rm(tempDir, { recursive: true, force: true });
    });

    it('formats the Google Drive backup folder path with DD-MM-YYYY date', () => {
        const date = new Date('2026-12-24T03:00:00Z');

        expect(formatDriveDateFolder(date))
            .toBe('24-12-2026');
        expect(buildDriveBackupFolderPath(date))
            .toBe('projects/cloudbot/backups/24-12-2026/ai-memory-backup');
    });

    it('reports clearly when Google Drive is not connected or its sign-in expired', async () => {
        const disconnected = new GoogleDriveBackupClient({
            connectedApps: {
                list: () => Promise.resolve([]),
                googleAccessToken: () => Promise.resolve(undefined),
            },
        });
        const expired = new GoogleDriveBackupClient({
            connectedApps: {
                list: () => Promise.resolve([connectedDriveApp('connected')]),
                googleAccessToken: () => Promise.resolve(undefined),
            },
        });
        const needsToken = new GoogleDriveBackupClient({
            connectedApps: {
                list: () => Promise.resolve([connectedDriveApp('needs_token')]),
                googleAccessToken: () => Promise.resolve(undefined),
            },
        });

        await expect(disconnected.connectionStatus())
            .resolves.toEqual({ status: 'not_connected', warning: DRIVE_NOT_CONNECTED_STATUS_WARNING });
        await expect(expired.connectionStatus())
            .resolves.toEqual({ status: 'auth_expired', warning: DRIVE_AUTH_EXPIRED_STATUS_WARNING });
        await expect(needsToken.connectionStatus())
            .resolves.toEqual({ status: 'auth_expired', warning: DRIVE_AUTH_EXPIRED_STATUS_WARNING });
    });

    it('creates the folder chain, uploads via resumable upload and verifies size and md5', async () => {
        const archivePath = join(tempDir, 'ai-memory-2026-12-24-030000.tar.gz');
        const payload = Buffer.from('fake-gzip-backup-bytes');
        const md5 = computeBufferMd5(payload);
        const createdFolders: { name: string; parent: string }[] = [];
        const requests: { method: string; url: string }[] = [];
        let folderCounter = 0;

        await writeFile(archivePath, payload);

        const fakeFetch: DriveFetchFunction = (url, init) => {
            const method = init.method ?? 'GET';

            requests.push({ method, url });

            if (method === 'GET' && url.startsWith('https://www.googleapis.com/drive/v3/files?')) {
                return Promise.resolve(jsonResponse({ files: [] }));
            }

            if (method === 'POST' && url.startsWith('https://www.googleapis.com/drive/v3/files?fields=id,name')) {
                const rawBody = typeof init.body === 'string' ? init.body : '';
                const parsed = JSON.parse(rawBody) as { name: string; parents: string[] };

                folderCounter += 1;
                createdFolders.push({ name: parsed.name, parent: parsed.parents[0] ?? '' });

                return Promise.resolve(jsonResponse({ id: `folder-${String(folderCounter)}`, name: parsed.name }));
            }

            if (method === 'POST' && url.startsWith('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable')) {
                return Promise.resolve(new Response(null, {
                    status: 200,
                    headers: { location: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=session-1' },
                }));
            }

            if (method === 'PUT' && url.includes('upload_id=session-1')) {
                return Promise.resolve(jsonResponse({
                    id: 'drive-file-1',
                    name: 'ai-memory-2026-12-24-030000.tar.gz',
                    size: String(payload.length),
                    md5Checksum: md5,
                }));
            }

            return Promise.resolve(new Response('unexpected', { status: 500 }));
        };

        const client = new GoogleDriveBackupClient({
            connectedApps: {
                list: () => Promise.resolve([connectedDriveApp()]),
                googleAccessToken: () => Promise.resolve('fake-access-token'),
            },
            fetchFunction: fakeFetch,
            now: () => new Date('2026-12-24T03:00:00Z'),
        });
        const uploaded = await client.uploadBackup(archivePath);

        expect(createdFolders)
            .toEqual([
                { name: 'projects', parent: 'root' },
                { name: 'cloudbot', parent: 'folder-1' },
                { name: 'backups', parent: 'folder-2' },
                { name: '24-12-2026', parent: 'folder-3' },
                { name: 'ai-memory-backup', parent: 'folder-4' },
            ]);
        expect(uploaded)
            .toEqual({
                fileId: 'drive-file-1',
                fileName: 'ai-memory-2026-12-24-030000.tar.gz',
                folderPath: 'projects/cloudbot/backups/24-12-2026/ai-memory-backup',
                remoteSizeBytes: payload.length,
                md5Checksum: md5,
            });
    });

    it('fails the upload when Google Drive reports a different file size or md5', async () => {
        const archivePath = join(tempDir, 'ai-memory-2026-12-24-030000.tar.gz');
        const payload = Buffer.from('fake-gzip-backup-bytes');

        await writeFile(archivePath, payload);

        const makeFetch = (remoteSize: string, remoteMd5: string): DriveFetchFunction => (url, init) => {
            const method = init.method ?? 'GET';

            if (method === 'GET') {
                return Promise.resolve(jsonResponse({ files: [{ id: 'existing-folder', name: 'x' }] }));
            }

            if (method === 'POST' && url.includes('uploadType=resumable')) {
                return Promise.resolve(new Response(null, {
                    status: 200,
                    headers: { location: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=session-2' },
                }));
            }

            return Promise.resolve(jsonResponse({
                id: 'drive-file-bad',
                name: 'ai-memory-2026-12-24-030000.tar.gz',
                size: remoteSize,
                md5Checksum: remoteMd5,
            }));
        };

        const sizeMismatchClient = new GoogleDriveBackupClient({
            connectedApps: {
                list: () => Promise.resolve([connectedDriveApp()]),
                googleAccessToken: () => Promise.resolve('fake-access-token'),
            },
            fetchFunction: makeFetch(String(payload.length - 1), computeBufferMd5(payload)),
        });
        const md5MismatchClient = new GoogleDriveBackupClient({
            connectedApps: {
                list: () => Promise.resolve([connectedDriveApp()]),
                googleAccessToken: () => Promise.resolve('fake-access-token'),
            },
            fetchFunction: makeFetch(String(payload.length), '00000000000000000000000000000000'),
        });

        await expect(sizeMismatchClient.uploadBackup(archivePath, new Date('2026-12-24T03:00:00Z')))
            .rejects.toThrow('size mismatch');
        await expect(md5MismatchClient.uploadBackup(archivePath, new Date('2026-12-24T03:00:00Z')))
            .rejects.toThrow('checksum mismatch');
    });

    it('rejects an upload session URL outside googleapis.com', async () => {
        const archivePath = join(tempDir, 'ai-memory-2026-12-24-030000.tar.gz');

        await writeFile(archivePath, 'bytes');

        const client = new GoogleDriveBackupClient({
            connectedApps: {
                list: () => Promise.resolve([connectedDriveApp()]),
                googleAccessToken: () => Promise.resolve('fake-access-token'),
            },
            fetchFunction: (url, init) => {
                if (init.method === 'GET') {
                    return Promise.resolve(jsonResponse({ files: [{ id: 'existing-folder', name: 'x' }] }));
                }

                if (url.includes('uploadType=resumable')) {
                    return Promise.resolve(new Response(null, {
                        status: 200,
                        headers: { location: 'https://evil.example/upload' },
                    }));
                }

                return Promise.resolve(new Response('unexpected', { status: 500 }));
            },
        });

        await expect(client.uploadBackup(archivePath, new Date('2026-12-24T03:00:00Z')))
            .rejects.toThrow('invalid upload session URL');
    });

    it('lists and downloads backups with size and checksum verification', async () => {
        const bytes = Buffer.from('downloaded-backup-archive');
        const md5 = computeBufferMd5(bytes);
        const destPath = join(tempDir, 'downloaded.tar.gz');
        const fakeFetch: DriveFetchFunction = (url) => {
            if (url.includes('name+%3D+%27projects%27') || url.includes('name+%3D+%27cloudbot%27') || url.includes('name+%3D+%27backups%27')) {
                return Promise.resolve(jsonResponse({ files: [{ id: 'backups-root', name: 'backups' }] }));
            }

            if (url.includes('%27backups-root%27+in+parents')) {
                return Promise.resolve(jsonResponse({ files: [{ id: 'date-folder-1', name: '24-12-2026', createdTime: '2026-12-24T03:00:00Z' }] }));
            }

            if (url.includes('name+%3D+%27ai-memory-backup%27')) {
                return Promise.resolve(jsonResponse({ files: [{ id: 'subject-folder-1', name: 'ai-memory-backup' }] }));
            }

            if (url.includes('%27subject-folder-1%27+in+parents')) {
                return Promise.resolve(jsonResponse({
                    files: [{
                        id: 'drive-file-99',
                        name: 'ai-memory-2026-12-24-030000.tar.gz',
                        size: String(bytes.length),
                        md5Checksum: md5,
                        createdTime: '2026-12-24T03:00:05Z',
                    }],
                }));
            }

            if (url.includes('/drive-file-99?fields=')) {
                return Promise.resolve(jsonResponse({
                    id: 'drive-file-99',
                    name: 'ai-memory-2026-12-24-030000.tar.gz',
                    size: String(bytes.length),
                    md5Checksum: md5,
                    trashed: false,
                }));
            }

            if (url.includes('/drive-file-99?alt=media')) {
                return Promise.resolve(new Response(new Uint8Array(bytes), { status: 200 }));
            }

            return Promise.resolve(new Response('unexpected', { status: 404 }));
        };

        const client = new GoogleDriveBackupClient({
            connectedApps: {
                list: () => Promise.resolve([connectedDriveApp()]),
                googleAccessToken: () => Promise.resolve('fake-access-token'),
            },
            fetchFunction: fakeFetch,
        });
        const listed = await client.listBackups();

        expect(listed)
            .toEqual([{
                fileId: 'drive-file-99',
                fileName: 'ai-memory-2026-12-24-030000.tar.gz',
                sizeBytes: bytes.length,
                dateFolder: '24-12-2026',
                folderPath: 'projects/cloudbot/backups/24-12-2026/ai-memory-backup',
                createdAt: '2026-12-24T03:00:05Z',
                md5Checksum: md5,
            }]);

        const downloaded = await client.downloadBackup('drive-file-99', destPath);

        expect(downloaded)
            .toEqual({ fileName: 'ai-memory-2026-12-24-030000.tar.gz', sizeBytes: bytes.length, md5Checksum: md5 });
        expect(await readFile(destPath))
            .toEqual(bytes);
    });
});
