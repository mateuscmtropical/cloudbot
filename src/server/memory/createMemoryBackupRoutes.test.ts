import { describe, expect, it, vi } from 'vitest';

import { DRIVE_BACKUP_FOLDER_PATTERN } from '../../shared/memoryBackupTypes.ts';
import type { MemoryBackupOverview, MemoryBackupResult, MemoryRestoreResult } from '../../shared/memoryBackupTypes.ts';
import {
    MemoryBackupBusyError,
    MemoryBackupNotFoundError,
    MemoryBackupValidationError,
} from './AiMemoryBackupService.ts';
import { createMemoryBackupRoutes } from './createMemoryBackupRoutes.ts';

function sampleOverview(canManage = true): MemoryBackupOverview {
    return {
        driveStatus: 'not_connected',
        driveWarning: 'Local backup saved. Google Drive is not connected, so no external copy was uploaded.',
        driveFolderPattern: DRIVE_BACKUP_FOLDER_PATTERN,
        localBackups: [],
        driveBackups: [],
        canManage,
    };
}

function sampleBackupResult(): MemoryBackupResult {
    return {
        local: {
            fileName: 'ai-memory-2026-12-24-030000.tar.gz',
            sizeBytes: 1024,
            createdAt: '2026-12-24T03:00:00.000Z',
            label: 'manual',
            isPreUpgrade: false,
        },
        drive: {
            status: 'not_connected',
            warning: 'Local backup saved. Google Drive is not connected, so no external copy was uploaded.',
        },
        rotatedFiles: [],
    };
}

function sampleRestoreResult(): MemoryRestoreResult {
    return {
        source: 'local',
        fileName: 'ai-memory-2026-12-24-030000.tar.gz',
        safetyBackupFileName: 'ai-memory-pre-restore-2026-12-24-030500.tar.gz',
        isServiceReady: true,
        status: { pages: 5, sessions: 2, version: '3.8.1' },
    };
}

describe('createMemoryBackupRoutes', () => {
    it('returns the backup overview and forwards includeDrive', async () => {
        const overview = vi.fn(() => Promise.resolve(sampleOverview()));
        const routes = createMemoryBackupRoutes({
            backups: {
                overview,
                createBackup: vi.fn(),
                restoreBackup: vi.fn(),
            },
        });

        const response = await routes.request('/api/memory/backups?includeDrive=1');

        expect(response.status)
            .toBe(200);
        expect(overview)
            .toHaveBeenCalledWith({ includeDrive: true, canManage: true });
    });

    it('creates a manual backup and returns 201', async () => {
        const createBackup = vi.fn(() => Promise.resolve(sampleBackupResult()));
        const routes = createMemoryBackupRoutes({
            backups: {
                overview: vi.fn(),
                createBackup,
                restoreBackup: vi.fn(),
            },
        });

        const response = await routes.request('/api/memory/backups', { method: 'POST' });

        expect(response.status)
            .toBe(201);
        expect(createBackup)
            .toHaveBeenCalledWith({ label: 'manual', uploadToDrive: true });
    });

    it('returns 409 when another backup or restore is already running', async () => {
        const routes = createMemoryBackupRoutes({
            backups: {
                overview: vi.fn(),
                createBackup: () => Promise.reject(new MemoryBackupBusyError()),
                restoreBackup: () => Promise.reject(new MemoryBackupBusyError()),
            },
        });

        const backupResponse = await routes.request('/api/memory/backups', { method: 'POST' });
        const restoreResponse = await routes.request('/api/memory/backups/restore', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ source: 'local', fileName: 'ai-memory-2026-12-24-030000.tar.gz' }),
        });

        expect(backupResponse.status)
            .toBe(409);
        expect(restoreResponse.status)
            .toBe(409);
    });

    it('restores a local or Drive backup and validates the request body', async () => {
        const restoreBackup = vi.fn(() => Promise.resolve(sampleRestoreResult()));
        const routes = createMemoryBackupRoutes({
            backups: {
                overview: vi.fn(),
                createBackup: vi.fn(),
                restoreBackup,
            },
        });

        const badResponse = await routes.request('/api/memory/backups/restore', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ source: 'other' }),
        });

        expect(badResponse.status)
            .toBe(400);

        const localResponse = await routes.request('/api/memory/backups/restore', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ source: 'local', fileName: 'ai-memory-2026-12-24-030000.tar.gz' }),
        });

        expect(localResponse.status)
            .toBe(200);
        expect(restoreBackup)
            .toHaveBeenCalledWith({ kind: 'local', fileName: 'ai-memory-2026-12-24-030000.tar.gz' });

        const driveResponse = await routes.request('/api/memory/backups/restore', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ source: 'drive', fileId: 'drive-id-1' }),
        });

        expect(driveResponse.status)
            .toBe(200);
        expect(restoreBackup)
            .toHaveBeenCalledWith({ kind: 'drive', fileId: 'drive-id-1' });
    });

    it('maps validation and not-found errors to 400 and 404', async () => {
        const routesValidation = createMemoryBackupRoutes({
            backups: {
                overview: vi.fn(),
                createBackup: vi.fn(),
                restoreBackup: () => Promise.reject(new MemoryBackupValidationError('bad archive')),
            },
        });
        const routesMissing = createMemoryBackupRoutes({
            backups: {
                overview: vi.fn(),
                createBackup: vi.fn(),
                restoreBackup: () => Promise.reject(new MemoryBackupNotFoundError('missing')),
            },
        });

        const bad = await routesValidation.request('/api/memory/backups/restore', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ source: 'local', fileName: 'ai-memory-bad.tar.gz' }),
        });
        const missing = await routesMissing.request('/api/memory/backups/restore', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ source: 'local', fileName: 'ai-memory-missing.tar.gz' }),
        });

        expect(bad.status)
            .toBe(400);
        expect(missing.status)
            .toBe(404);
    });

    it('refuses backup and restore for non-admin members in a shared group', async () => {
        const routes = createMemoryBackupRoutes({
            backups: {
                overview: opts => Promise.resolve(sampleOverview(opts?.canManage ?? false)),
                createBackup: vi.fn(() => Promise.resolve(sampleBackupResult())),
                restoreBackup: vi.fn(() => Promise.resolve(sampleRestoreResult())),
            },
            isGroup: true,
            readActing: () => ({ name: 'Alex', role: 'member' }),
        });

        const getResponse = await routes.request('/api/memory/backups');
        const postBackup = await routes.request('/api/memory/backups', { method: 'POST' });
        const postRestore = await routes.request('/api/memory/backups/restore', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ source: 'local', fileName: 'ai-memory-2026-12-24-030000.tar.gz' }),
        });

        expect(getResponse.status)
            .toBe(200);
        expect(postBackup.status)
            .toBe(403);
        expect(postRestore.status)
            .toBe(403);
    });
});
