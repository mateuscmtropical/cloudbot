import { useCallback, useEffect, useState } from 'react';
import type { ReactElement } from 'react';

import type { DriveMemoryBackup, LocalMemoryBackup, MemoryBackupOverview, MemoryBackupResult, MemoryRestoreResult } from '../../shared/memoryBackupTypes.ts';
import {
    RequestFailedError,
    createMemoryBackup,
    getMemoryBackups,
    restoreDriveMemoryBackup,
    restoreLocalMemoryBackup,
} from '../apiClient.ts';
import { Button } from './Button.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { ListGroup } from './ListGroup.tsx';
import { ListRow } from './ListRow.tsx';
import { PanelHeader } from './PanelHeader.tsx';

interface MemoryBackupPanelProps {
    onClose: () => void;
    onOpenConnectApps?: (() => void) | undefined;
}

type PendingRestore
    = | { source: 'local'; fileName: string }
        | { source: 'drive'; fileId: string; fileName: string };

const BYTES_PER_KIB = 1024;
const BYTES_PER_MIB = 1024 * 1024;

function formatBytes(sizeBytes: number): string {
    if (sizeBytes >= BYTES_PER_MIB) {
        const megabytes = sizeBytes / BYTES_PER_MIB;

        return `${megabytes.toFixed(1)} MB`;
    }

    if (sizeBytes >= BYTES_PER_KIB) {
        const kilobytes = sizeBytes / BYTES_PER_KIB;

        return `${kilobytes.toFixed(1)} KB`;
    }

    return `${String(sizeBytes)} B`;
}

function formatDateTime(iso: string): string {
    const parsed = new Date(iso);
    const parsedTime = parsed.getTime();

    if (Number.isNaN(parsedTime)) {
        return iso;
    }

    return parsed.toLocaleString();
}

function describeBackupOutcome(result: MemoryBackupResult): string {
    const sizeText = formatBytes(result.local.sizeBytes);

    if (result.drive.status === 'uploaded' && result.drive.folderPath !== undefined) {
        return `Saved ${result.local.fileName} (${sizeText}) locally and uploaded to Google Drive (${result.drive.folderPath}).`;
    }

    if (result.drive.warning !== undefined) {
        return `${result.drive.warning} (${result.local.fileName}, ${sizeText}).`;
    }

    return `Saved ${result.local.fileName} (${sizeText}) locally.`;
}

function describeRestoreOutcome(result: MemoryRestoreResult): string {
    const parts = [`Restored ${result.fileName}.`];

    if (result.safetyBackupFileName !== undefined) {
        parts.push(`Safety backup saved as ${result.safetyBackupFileName}.`);
    }

    if (result.status?.pages !== undefined) {
        const pages = String(result.status.pages);
        const sessions = String(result.status.sessions ?? 0);

        parts.push(`Memory is back with ${pages} pages and ${sessions} sessions.`);
    } else if (result.isServiceReady) {
        parts.push('Memory service restarted and is ready.');
    } else {
        parts.push('Memory service is still restarting.');
    }

    return parts.join(' ');
}

function readRequestError(error: unknown, fallback: string): string {
    if (error instanceof RequestFailedError && error.serverMessage !== undefined) {
        return error.serverMessage;
    }

    return fallback;
}

function MemoryBackupPanel({ onClose, onOpenConnectApps }: MemoryBackupPanelProps): ReactElement {
    const [overview, setOverview] = useState<MemoryBackupOverview | undefined>(undefined);
    const [isUnavailable, setIsUnavailable] = useState(false);
    const [problem, setProblem] = useState<string | undefined>(undefined);
    const [notice, setNotice] = useState<string | undefined>(undefined);
    const [isBackingUp, setIsBackingUp] = useState(false);
    const [pendingRestore, setPendingRestore] = useState<PendingRestore | undefined>(undefined);
    const [isRestoring, setIsRestoring] = useState(false);

    const refreshOverview = useCallback((includeDrive: boolean): Promise<void> => {
        return getMemoryBackups(includeDrive)
            .then((data) => {
                setOverview(data);
                setIsUnavailable(false);
                setProblem(undefined);
            })
            .catch((error: unknown) => {
                if (error instanceof RequestFailedError && error.status === 404) {
                    setIsUnavailable(true);
                    setProblem(undefined);

                    return;
                }

                const message = readRequestError(error, 'Could not load memory backups.');

                setProblem(message);
            });
    }, []);

    useEffect(() => {
        let isCurrent = true;

        getMemoryBackups(true)
            .then((data) => {
                if (isCurrent) {
                    setOverview(data);
                    setIsUnavailable(false);
                    setProblem(undefined);
                }
            })
            .catch((error: unknown) => {
                if (!isCurrent) {
                    return;
                }

                if (error instanceof RequestFailedError && error.status === 404) {
                    setIsUnavailable(true);
                    setProblem(undefined);

                    return;
                }

                const message = readRequestError(error, 'Could not load memory backups.');

                setProblem(message);
            });

        return () => {
            isCurrent = false;
        };
    }, []);

    function handleCreateBackup(): void {
        setIsBackingUp(true);
        setProblem(undefined);
        setNotice(undefined);
        createMemoryBackup()
            .then((result) => {
                const outcomeText = describeBackupOutcome(result);

                setNotice(outcomeText);

                return refreshOverview(true);
            })
            .catch((error: unknown) => {
                const message = readRequestError(error, 'Could not create a memory backup.');

                setProblem(message);
            })
            .finally(() => {
                setIsBackingUp(false);
            });
    }

    function confirmRestore(): void {
        if (pendingRestore === undefined) {
            return;
        }

        const target = pendingRestore;

        setIsRestoring(true);
        setProblem(undefined);
        setNotice(undefined);

        const request = target.source === 'local'
            ? restoreLocalMemoryBackup(target.fileName)
            : restoreDriveMemoryBackup(target.fileId);

        request
            .then((result) => {
                const outcomeText = describeRestoreOutcome(result);

                setNotice(outcomeText);
                setPendingRestore(undefined);

                return refreshOverview(true);
            })
            .catch((error: unknown) => {
                const message = readRequestError(error, 'Could not restore the memory backup.');

                setProblem(message);
                setPendingRestore(undefined);
            })
            .finally(() => {
                setIsRestoring(false);
            });
    }

    const canManage = overview?.canManage ?? false;
    const driveStatusLabel = overview === undefined
        ? 'Checking...'
        : overview.driveStatus === 'connected'
            ? 'Connected'
            : overview.driveStatus === 'auth_expired'
                ? 'Sign-in expired'
                : 'Not connected';

    function renderLocalRow(backup: LocalMemoryBackup): ReactElement {
        const tag = backup.isPreUpgrade ? 'Pre-upgrade, ' : '';
        const description = `${tag}${formatBytes(backup.sizeBytes)}, ${formatDateTime(backup.createdAt)}`;

        return (
            <ListRow
                key={backup.fileName}
                title={backup.fileName}
                description={description}
                trailingControl={canManage
                    ? (
                            <Button
                                onClick={() => {
                                    setPendingRestore({ source: 'local', fileName: backup.fileName });
                                }}
                                disabled={isBackingUp || isRestoring}
                            >
                                Restore
                            </Button>
                        )
                    : undefined}
            />
        );
    }

    function renderDriveRow(backup: DriveMemoryBackup): ReactElement {
        const description = `${backup.dateFolder}, ${formatBytes(backup.sizeBytes)}`;

        return (
            <ListRow
                key={backup.fileId}
                title={backup.fileName}
                description={description}
                trailingControl={canManage
                    ? (
                            <Button
                                onClick={() => {
                                    setPendingRestore({ source: 'drive', fileId: backup.fileId, fileName: backup.fileName });
                                }}
                                disabled={isBackingUp || isRestoring}
                            >
                                Restore
                            </Button>
                        )
                    : undefined}
            />
        );
    }

    return (
        <section className="people-panel" aria-labelledby="memory-backups-title">
            <PanelHeader
                className="people-panel-header settings-page-header"
                closeLabel="Close memory backups"
                onClose={onClose}
                title="Memory backups"
                titleId="memory-backups-title"
                description="Local snapshots of long-term memory, with optional copies in Google Drive."
            />

            <div className="account-panel-content">
                {isUnavailable
                    ? <p className="settings-help-text" role="status">Long-term memory (ai-memory) is turned off on this server.</p>
                    : null}

                {overview === undefined && !isUnavailable && problem === undefined
                    ? <p className="settings-help-text" role="status">Loading...</p>
                    : null}

                {overview === undefined
                    ? null
                    : (
                            <>
                                {overview.startupBlockedReason === undefined
                                    ? null
                                    : <p className="settings-error" role="alert">{overview.startupBlockedReason}</p>}

                                <div className="settings-section">
                                    <ListGroup label="Google Drive" ariaLabel="Google Drive backup status">
                                        <ListRow
                                            title="Status"
                                            value={driveStatusLabel}
                                            description={`Folder: ${overview.driveFolderPattern}`}
                                        />
                                    </ListGroup>
                                    {overview.driveWarning === undefined
                                        ? null
                                        : <p className="settings-help-text" role="status">{overview.driveWarning}</p>}
                                    {overview.driveStatus !== 'connected' && onOpenConnectApps !== undefined
                                        ? (
                                                <Button onClick={onOpenConnectApps}>
                                                    Open Connect apps
                                                </Button>
                                            )
                                        : null}
                                </div>

                                {canManage
                                    ? (
                                            <div className="settings-section">
                                                <Button
                                                    onClick={handleCreateBackup}
                                                    disabled={isBackingUp || isRestoring}
                                                >
                                                    {isBackingUp ? 'Backing up...' : 'Back up now'}
                                                </Button>
                                            </div>
                                        )
                                    : <p className="settings-help-text">Only a group owner or admin can create or restore backups.</p>}

                                {notice === undefined ? null : <p className="settings-help-text" role="status">{notice}</p>}
                                {problem === undefined ? null : <p className="settings-error" role="alert">{problem}</p>}

                                <div className="settings-section">
                                    <ListGroup label="Local backups" ariaLabel="Local memory backups">
                                        {overview.localBackups.length === 0
                                            ? <ListRow title="No local backups yet." />
                                            : overview.localBackups.map(renderLocalRow)}
                                    </ListGroup>
                                </div>

                                {overview.driveStatus === 'connected'
                                    ? (
                                            <div className="settings-section">
                                                <ListGroup label="Google Drive backups" ariaLabel="Google Drive memory backups">
                                                    {overview.driveBackups.length === 0
                                                        ? <ListRow title="No Google Drive backups found." />
                                                        : overview.driveBackups.map(renderDriveRow)}
                                                </ListGroup>
                                                {overview.driveListError === undefined
                                                    ? null
                                                    : <p className="settings-error" role="alert">{overview.driveListError}</p>}
                                            </div>
                                        )
                                    : null}
                            </>
                        )}

                {overview === undefined && problem !== undefined
                    ? <p className="settings-error" role="alert">{problem}</p>
                    : null}
            </div>

            {pendingRestore === undefined
                ? null
                : (
                        <ConfirmDialog
                            title="Restore memory backup?"
                            message={`Restore ${pendingRestore.fileName}? A local safety backup of the current memory is saved first, and ai-memory restarts during the restore.`}
                            confirmLabel="Restore"
                            busyLabel="Restoring..."
                            isBusy={isRestoring}
                            onConfirm={confirmRestore}
                            onCancel={() => {
                                if (!isRestoring) {
                                    setPendingRestore(undefined);
                                }
                            }}
                        />
                    )}
        </section>
    );
}

export { MemoryBackupPanel };
export type { MemoryBackupPanelProps };
