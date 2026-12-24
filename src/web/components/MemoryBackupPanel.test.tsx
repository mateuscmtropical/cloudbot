// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DRIVE_BACKUP_FOLDER_PATTERN } from '../../shared/memoryBackupTypes.ts';
import type { MemoryBackupOverview, MemoryBackupResult, MemoryRestoreResult } from '../../shared/memoryBackupTypes.ts';
import * as apiClient from '../apiClient.ts';
import { MemoryBackupPanel } from './MemoryBackupPanel.tsx';

function makeOverview(overrides: Partial<MemoryBackupOverview> = {}): MemoryBackupOverview {
    return {
        driveStatus: 'not_connected',
        driveWarning: 'Google Drive is not connected. Backups are saved locally only until you connect Google Drive.',
        driveFolderPattern: DRIVE_BACKUP_FOLDER_PATTERN,
        localBackups: [
            {
                fileName: 'ai-memory-2026-12-24-030000.tar.gz',
                sizeBytes: 4096,
                createdAt: '2026-12-24T03:00:00.000Z',
                label: 'manual',
                isPreUpgrade: false,
            },
        ],
        driveBackups: [],
        canManage: true,
        ...overrides,
    };
}

describe('MemoryBackupPanel', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    afterEach(cleanup);

    it('shows a clear warning when Google Drive is not connected and lists local backups', async () => {
        vi.spyOn(apiClient, 'getMemoryBackups')
            .mockResolvedValue(makeOverview());

        render(<MemoryBackupPanel onClose={vi.fn()} />);

        await screen.findByText('ai-memory-2026-12-24-030000.tar.gz');
        expect(screen.getByText(/Google Drive is not connected/))
            .toBeTruthy();
    });

    it('shows an alert when ai-memory startup was blocked by a failed pre-upgrade backup', async () => {
        vi.spyOn(apiClient, 'getMemoryBackups')
            .mockResolvedValue(makeOverview({
                startupBlockedReason: 'ai-memory was kept stopped because the automatic pre-upgrade backup failed: disk full',
            }));

        render(<MemoryBackupPanel onClose={vi.fn()} />);

        await screen.findByText(/automatic pre-upgrade backup failed: disk full/);
    });

    it('creates a backup and displays the upload result', async () => {
        const result: MemoryBackupResult = {
            local: {
                fileName: 'ai-memory-2026-12-24-040000.tar.gz',
                sizeBytes: 8192,
                createdAt: '2026-12-24T04:00:00.000Z',
                label: 'manual',
                isPreUpgrade: false,
            },
            drive: {
                status: 'uploaded',
                folderPath: 'projects/cloudbot/backups/24-12-2026/ai-memory-backup',
                fileId: 'file-1',
                remoteSizeBytes: 8192,
            },
            rotatedFiles: [],
        };

        vi.spyOn(apiClient, 'getMemoryBackups')
            .mockResolvedValue(makeOverview({ driveStatus: 'connected', driveWarning: undefined }));
        const createSpy = vi.spyOn(apiClient, 'createMemoryBackup')
            .mockResolvedValue(result);

        render(<MemoryBackupPanel onClose={vi.fn()} />);

        const backupButton = await screen.findByRole('button', { name: 'Back up now' });

        fireEvent.click(backupButton);

        await screen.findByText(/uploaded to Google Drive/);
        expect(createSpy)
            .toHaveBeenCalledOnce();
    });

    it('asks for confirmation before restoring a local backup', async () => {
        const restoreResult: MemoryRestoreResult = {
            source: 'local',
            fileName: 'ai-memory-2026-12-24-030000.tar.gz',
            safetyBackupFileName: 'ai-memory-pre-restore-2026-12-24-040100.tar.gz',
            isServiceReady: true,
            status: { pages: 5, sessions: 2, version: '3.8.1' },
        };

        vi.spyOn(apiClient, 'getMemoryBackups')
            .mockResolvedValue(makeOverview());
        const restoreSpy = vi.spyOn(apiClient, 'restoreLocalMemoryBackup')
            .mockResolvedValue(restoreResult);

        render(<MemoryBackupPanel onClose={vi.fn()} />);

        const restoreRowButton = await screen.findByRole('button', { name: 'Restore' });

        fireEvent.click(restoreRowButton);
        expect(screen.getByText('Restore memory backup?'))
            .toBeTruthy();

        const buttons = screen.getAllByRole('button', { name: 'Restore' });
        const confirmButton = buttons[buttons.length - 1]!;

        fireEvent.click(confirmButton);

        await waitFor(() => {
            expect(restoreSpy)
                .toHaveBeenCalledWith('ai-memory-2026-12-24-030000.tar.gz');
        });
        await screen.findByText(/5 pages and 2 sessions/);
    });
});
