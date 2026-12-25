// Types for long-term memory (ai-memory) backup and restore shared by the server and the web app.

type MemoryBackupLabel = 'scheduled' | 'manual' | 'pre-upgrade' | 'pre-restore';

type MemoryDriveConnectionStatus = 'connected' | 'not_connected' | 'auth_expired';

type MemoryDriveUploadStatus = 'uploaded' | 'not_connected' | 'auth_expired' | 'failed' | 'skipped';

interface LocalMemoryBackup {
    fileName: string;
    sizeBytes: number;
    createdAt: string;
    label: MemoryBackupLabel;
    isPreUpgrade: boolean;
}

interface DriveMemoryBackup {
    fileId: string;
    fileName: string;
    sizeBytes: number;
    dateFolder: string;
    folderPath: string;
    createdAt: string;
    md5Checksum?: string | undefined;
}

interface MemoryDriveUploadOutcome {
    status: MemoryDriveUploadStatus;
    folderPath?: string | undefined;
    fileId?: string | undefined;
    remoteSizeBytes?: number | undefined;
    md5Checksum?: string | undefined;
    warning?: string | undefined;
}

interface MemoryBackupResult {
    local: LocalMemoryBackup;
    drive: MemoryDriveUploadOutcome;
    rotatedFiles: string[];
}

interface MemoryRestoreStatusSummary {
    pages?: number | undefined;
    sessions?: number | undefined;
    version?: string | undefined;
}

interface MemoryRestoreResult {
    source: 'local' | 'drive';
    fileName: string;
    safetyBackupFileName?: string | undefined;
    isServiceReady: boolean;
    status?: MemoryRestoreStatusSummary | undefined;
}

interface MemoryBackupOverview {
    driveStatus: MemoryDriveConnectionStatus;
    driveWarning?: string | undefined;
    driveFolderPattern: string;
    localBackups: LocalMemoryBackup[];
    driveBackups: DriveMemoryBackup[];
    driveListError?: string | undefined;
    lastResult?: MemoryBackupResult | undefined;
    startupBlockedReason?: string | undefined;
    canManage: boolean;
}

const DRIVE_BACKUP_FOLDER_PATTERN = 'projects/cloudbot/backups/<DD-MM-YYYY>/ai-memory-backup';

export { DRIVE_BACKUP_FOLDER_PATTERN };
export type {
    DriveMemoryBackup,
    LocalMemoryBackup,
    MemoryBackupLabel,
    MemoryBackupOverview,
    MemoryBackupResult,
    MemoryDriveConnectionStatus,
    MemoryDriveUploadOutcome,
    MemoryDriveUploadStatus,
    MemoryRestoreResult,
    MemoryRestoreStatusSummary,
};
