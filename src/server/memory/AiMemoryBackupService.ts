import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import type {
    DriveMemoryBackup,
    LocalMemoryBackup,
    MemoryBackupLabel,
    MemoryBackupOverview,
    MemoryBackupResult,
    MemoryDriveUploadOutcome,
    MemoryRestoreResult,
    MemoryRestoreStatusSummary,
} from '../../shared/memoryBackupTypes.ts';
import { DRIVE_BACKUP_FOLDER_PATTERN } from '../../shared/memoryBackupTypes.ts';
import { AI_MEMORY_PATH } from './AiMemoryService.ts';
import type { AiMemoryService } from './AiMemoryService.ts';
import {
    DRIVE_AUTH_EXPIRED_WARNING,
    DRIVE_NOT_CONNECTED_STATUS_WARNING,
    DRIVE_NOT_CONNECTED_WARNING,
} from './GoogleDriveBackupClient.ts';
import type { GoogleDriveBackupClient } from './GoogleDriveBackupClient.ts';
import { validateBackupArchive } from './memoryBackupArchive.ts';
import { createOfflineMemoryBackupArchive } from './offlineMemorySnapshot.ts';
import type { OfflineMemorySnapshotOptions, OfflineMemorySnapshotResult } from './offlineMemorySnapshot.ts';

// Runs consistent ai-memory backups (local copy with rotation + optional Google Drive upload with size verification)
// and safe restores strictly inside the server process, where only the cloudbot user can read the store.

const execFileAsync = promisify(execFile);
const BACKUP_ROOT_NAME = 'backups';
const BACKUP_SUBDIR_NAME = 'ai-memory';
const DEFAULT_MAX_LOCAL_BACKUPS = 7;
const MAX_PRE_UPGRADE_BACKUPS = 4;
const MAX_PRE_RESTORE_BACKUPS = 2;
const DEFAULT_BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const INITIAL_SCHEDULE_DELAY_MS = 60 * 1000;
const COMMAND_TIMEOUT_MS = 120 * 1000;
const READY_BEFORE_BACKUP_MS = 10 * 1000;
const READY_AFTER_RESTORE_MS = 15 * 1000;
const MAX_COMMAND_BUFFER_BYTES = 1024 * 1024;
const LAST_RESULT_SETTING_KEY = 'memory.backup.lastResult';
const LAST_BINARY_VERSION_SETTING_KEY = 'memory.backup.lastBinaryVersion';
const LAST_BINARY_VERSION_FILE = '.last-binary-version';
const BACKUP_FILE_NAME_PATTERN = /^ai-memory-[a-z0-9._-]+\.tar\.gz$/i;
const VERSION_TAG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/i;
const BINARY_VERSION_OUTPUT_PATTERN = /ai-memory\s+([0-9]+(?:\.[0-9]+){1,2}(?:-[a-z0-9.]+)?)/i;

interface CommandOutput {
    stdout: string;
    stderr: string;
}

type MemoryCommandRunner = (
    binaryPath: string,
    args: string[],
    env: Record<string, string>,
) => Promise<CommandOutput>;

type MemoryBackupSettingsStore = {
    get: (key: string) => Promise<string | undefined>;
    set: (key: string, value: string) => Promise<void>;
};

type MemoryServiceControl = Pick<
    AiMemoryService,
    'getBinaryPath' | 'storeFolder' | 'configFilePath' | 'serverBaseUrl' | 'serverConfig' | 'waitUntilReady' | 'start' | 'stopAndWait'
> & Partial<Pick<AiMemoryService, 'readToken'>>;

type MemoryDriveClient = Pick<
    GoogleDriveBackupClient,
    'connectionStatus' | 'uploadBackup' | 'listBackups' | 'downloadBackup'
>;

type OfflineSnapshotFunction = (options: OfflineMemorySnapshotOptions) => Promise<OfflineMemorySnapshotResult>;

interface PreStartCheckResult {
    canStart: boolean;
    action: 'fresh' | 'unchanged' | 'backed_up' | 'blocked';
    currentVersion?: string | undefined;
    previousVersion?: string | undefined;
    backupFileName?: string | undefined;
    reason?: string | undefined;
}

interface AiMemoryBackupServiceOptions {
    dataDir: string;
    aiMemory: MemoryServiceControl;
    driveClient?: MemoryDriveClient | undefined;
    settings?: MemoryBackupSettingsStore | undefined;
    maxLocalBackups?: number | undefined;
    backupIntervalMs?: number | undefined;
    initialDelayMs?: number | undefined;
    runCommand?: MemoryCommandRunner | undefined;
    createOfflineSnapshot?: OfflineSnapshotFunction | undefined;
    now?: (() => Date) | undefined;
    log?: ((message: string) => void) | undefined;
}

interface CreateBackupOptions {
    label?: MemoryBackupLabel | undefined;
    versionTag?: string | undefined;
    uploadToDrive?: boolean | undefined;
    protectedFileNames?: string[] | undefined;
}

type RestoreBackupSource
    = | { kind: 'local'; fileName: string }
        | { kind: 'drive'; fileId: string }
        | { kind: 'file'; archivePath: string };

class MemoryBackupBusyError extends Error {
    constructor() {
        super('Another memory backup or restore is already running.');
        this.name = 'MemoryBackupBusyError';
    }
}

class MemoryBackupNotFoundError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'MemoryBackupNotFoundError';
    }
}

class MemoryBackupValidationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'MemoryBackupValidationError';
    }
}

function padTwo(value: number): string {
    return String(value)
        .padStart(2, '0');
}

function formatBackupTimestamp(date: Date): string {
    const utcYear = date.getUTCFullYear();
    const year = String(utcYear);
    const utcMonth = date.getUTCMonth() + 1;
    const month = padTwo(utcMonth);
    const utcDay = date.getUTCDate();
    const day = padTwo(utcDay);
    const utcHours = date.getUTCHours();
    const hours = padTwo(utcHours);
    const utcMinutes = date.getUTCMinutes();
    const minutes = padTwo(utcMinutes);
    const utcSeconds = date.getUTCSeconds();
    const seconds = padTwo(utcSeconds);

    return `${year}-${month}-${day}-${hours}${minutes}${seconds}`;
}

function buildBackupFileName(date: Date, label: MemoryBackupLabel, versionTag?: string): string {
    const stamp = formatBackupTimestamp(date);

    if (label === 'pre-upgrade') {
        const cleanTag = versionTag !== undefined && VERSION_TAG_PATTERN.test(versionTag) ? `-${versionTag}` : '';

        return `ai-memory-pre-upgrade${cleanTag}-${stamp}.tar.gz`;
    }

    if (label === 'pre-restore') {
        return `ai-memory-pre-restore-${stamp}.tar.gz`;
    }

    return `ai-memory-${stamp}.tar.gz`;
}

function inferBackupLabel(fileName: string): MemoryBackupLabel {
    if (fileName.startsWith('ai-memory-pre-upgrade-')) {
        return 'pre-upgrade';
    }

    if (fileName.startsWith('ai-memory-pre-restore-')) {
        return 'pre-restore';
    }

    return 'manual';
}

function isValidBackupFileName(fileName: string): boolean {
    if (!BACKUP_FILE_NAME_PATTERN.test(fileName)) {
        return false;
    }

    return basename(fileName) === fileName && !fileName.includes('..');
}

const ANSI_ESCAPE_PREFIX = String.fromCharCode(0x1b);
const ANSI_ESCAPE_PATTERN = new RegExp(`${ANSI_ESCAPE_PREFIX}\\[[0-9;]*m`, 'g');

// Strips ANSI escape sequences and returns the concise Error line from ai-memory stderr without exposing local paths.
function extractCommandErrorReason(error: unknown): string {
    if (typeof error === 'object' && error !== null && 'stderr' in error && typeof error.stderr === 'string') {
        const cleanStderr = error.stderr.replace(ANSI_ESCAPE_PATTERN, '');
        const lines = cleanStderr.split(/\r?\n/)
            .map(line => line.trim())
            .filter(line => line !== '');
        const errorLine = lines.find(line => line.startsWith('Error:'));

        if (errorLine !== undefined) {
            return errorLine.slice('Error:'.length)
                .trim();
        }
    }

    return 'The ai-memory command failed.';
}

async function defaultRunCommand(
    binaryPath: string,
    args: string[],
    env: Record<string, string>,
): Promise<CommandOutput> {
    try {
        const result = await execFileAsync(binaryPath, args, {
            env,
            timeout: COMMAND_TIMEOUT_MS,
            maxBuffer: MAX_COMMAND_BUFFER_BYTES,
        });

        return { stdout: result.stdout, stderr: result.stderr };
    } catch (error: unknown) {
        const reason = extractCommandErrorReason(error);

        throw new Error(reason, { cause: error });
    }
}

function parseStatusJson(stdout: string): MemoryRestoreStatusSummary | undefined {
    const jsonStart = stdout.indexOf('{');

    if (jsonStart === -1) {
        return undefined;
    }

    const jsonText = stdout.slice(jsonStart);
    let parsed: unknown;

    try {
        parsed = JSON.parse(jsonText);
    } catch {
        return undefined;
    }

    if (typeof parsed !== 'object' || parsed === null) {
        return undefined;
    }

    const record = parsed as Record<string, unknown>;
    const counts = typeof record.counts === 'object' && record.counts !== null
        ? record.counts as Record<string, unknown>
        : undefined;
    const pages = typeof counts?.pages_latest === 'number' ? counts.pages_latest : undefined;
    const sessions = typeof counts?.sessions === 'number' ? counts.sessions : undefined;
    const version = typeof record.version === 'string' ? record.version : undefined;

    if (pages === undefined && sessions === undefined && version === undefined) {
        return undefined;
    }

    return {
        ...(pages === undefined ? {} : { pages }),
        ...(sessions === undefined ? {} : { sessions }),
        ...(version === undefined ? {} : { version }),
    };
}

function parseBinaryVersion(stdout: string): string | undefined {
    const trimmed = stdout.trim();
    const match = BINARY_VERSION_OUTPUT_PATTERN.exec(trimmed);
    const version = match?.[1];

    return version !== undefined && VERSION_TAG_PATTERN.test(version) ? version : undefined;
}

function readErrorMessage(error: unknown, fallback: string): string {
    if (error instanceof Error && error.message.trim() !== '') {
        return error.message;
    }

    return fallback;
}

class AiMemoryBackupService {
    private readonly backupDir: string;
    private readonly aiMemory: MemoryServiceControl;
    private readonly driveClient: MemoryDriveClient | undefined;
    private readonly settings: MemoryBackupSettingsStore | undefined;
    private readonly maxLocalBackups: number;
    private readonly backupIntervalMs: number;
    private readonly initialDelayMs: number;
    private readonly runCommand: MemoryCommandRunner;
    private readonly createOfflineSnapshot: OfflineSnapshotFunction;
    private readonly now: () => Date;
    private readonly log: (message: string) => void;
    private isOperationRunning = false;
    private isScheduleActive = false;
    private scheduleTimer: NodeJS.Timeout | undefined;
    private lastResultCache: MemoryBackupResult | undefined;
    private startupBlockedReason: string | undefined;

    constructor(options: AiMemoryBackupServiceOptions) {
        this.backupDir = join(options.dataDir, BACKUP_ROOT_NAME, BACKUP_SUBDIR_NAME);
        this.aiMemory = options.aiMemory;
        this.driveClient = options.driveClient;
        this.settings = options.settings;
        this.maxLocalBackups = Math.max(1, options.maxLocalBackups ?? DEFAULT_MAX_LOCAL_BACKUPS);
        this.backupIntervalMs = options.backupIntervalMs ?? DEFAULT_BACKUP_INTERVAL_MS;
        this.initialDelayMs = options.initialDelayMs ?? INITIAL_SCHEDULE_DELAY_MS;
        this.runCommand = options.runCommand ?? defaultRunCommand;
        this.createOfflineSnapshot = options.createOfflineSnapshot ?? createOfflineMemoryBackupArchive;
        this.now = options.now ?? (() => new Date());
        this.log = options.log ?? console.error;
    }

    backupDirectory(): string {
        return this.backupDir;
    }

    blockedReason(): string | undefined {
        return this.startupBlockedReason;
    }

    // Runs on server startup BEFORE aiMemory.start().
    // If an existing database was last opened by a different or unknown ai-memory version, takes a consistent
    // offline pre-upgrade snapshot without running the new binary on the database. If the snapshot fails,
    // returns canStart: false so the new binary never migrates an unbacked-up database silently.
    async prepareBeforeStart(): Promise<PreStartCheckResult> {
        return this.withLock(() => this.performPreStartCheck());
    }

    startSchedule(): void {
        if (this.isScheduleActive) {
            return;
        }

        this.isScheduleActive = true;
        this.armScheduleTimer(this.initialDelayMs);
    }

    stopSchedule(): void {
        this.isScheduleActive = false;

        if (this.scheduleTimer !== undefined) {
            clearTimeout(this.scheduleTimer);
            this.scheduleTimer = undefined;
        }
    }

    private armScheduleTimer(delayMs: number): void {
        if (!this.isScheduleActive) {
            return;
        }

        if (this.scheduleTimer !== undefined) {
            clearTimeout(this.scheduleTimer);
        }

        const boundedDelay = Math.max(10, delayMs);

        this.scheduleTimer = setTimeout(() => {
            this.scheduleTimer = undefined;
            void this.runScheduledIfDue();
        }, boundedDelay);
        this.scheduleTimer.unref();
    }

    async listLocalBackups(): Promise<LocalMemoryBackup[]> {
        let names: string[];

        try {
            names = await readdir(this.backupDir);
        } catch {
            return [];
        }

        const validNames = names.filter(isValidBackupFileName);
        const statReads = validNames.map(async (fileName): Promise<LocalMemoryBackup | undefined> => {
            try {
                const filePath = join(this.backupDir, fileName);
                const fileStats = await stat(filePath);

                if (!fileStats.isFile()) {
                    return undefined;
                }

                const label = inferBackupLabel(fileName);

                return {
                    fileName,
                    sizeBytes: fileStats.size,
                    createdAt: fileStats.mtime.toISOString(),
                    label,
                    isPreUpgrade: label === 'pre-upgrade',
                };
            } catch {
                return undefined;
            }
        });
        const settled = await Promise.all(statReads);
        const entries = settled.filter((item): item is LocalMemoryBackup => item !== undefined);

        return entries.sort((left, right) => {
            const byTime = right.createdAt.localeCompare(left.createdAt);

            return byTime !== 0 ? byTime : right.fileName.localeCompare(left.fileName);
        });
    }

    async overview(options: { includeDrive?: boolean; canManage?: boolean } = {}): Promise<MemoryBackupOverview> {
        const localBackups = await this.listLocalBackups();
        const lastResult = await this.readLastResult();
        const driveConnection = this.driveClient === undefined
            ? { status: 'not_connected' as const, warning: DRIVE_NOT_CONNECTED_STATUS_WARNING }
            : await this.driveClient.connectionStatus();
        let driveBackups: DriveMemoryBackup[] = [];
        let driveListError: string | undefined;

        if (options.includeDrive === true && driveConnection.status === 'connected' && this.driveClient !== undefined) {
            try {
                driveBackups = await this.driveClient.listBackups();
            } catch (error: unknown) {
                driveListError = readErrorMessage(error, 'Could not list backups in Google Drive.');
            }
        }

        return {
            driveStatus: driveConnection.status,
            ...(driveConnection.warning === undefined ? {} : { driveWarning: driveConnection.warning }),
            driveFolderPattern: DRIVE_BACKUP_FOLDER_PATTERN,
            localBackups,
            driveBackups,
            ...(driveListError === undefined ? {} : { driveListError }),
            ...(lastResult === undefined ? {} : { lastResult }),
            ...(this.startupBlockedReason === undefined ? {} : { startupBlockedReason: this.startupBlockedReason }),
            canManage: options.canManage ?? true,
        };
    }

    async createBackup(options: CreateBackupOptions = {}): Promise<MemoryBackupResult> {
        return this.withLock(() => this.performBackup(options));
    }

    async restoreBackup(source: RestoreBackupSource): Promise<MemoryRestoreResult> {
        return this.withLock(() => this.performRestore(source));
    }

    private async withLock<Result>(work: () => Promise<Result>): Promise<Result> {
        if (this.isOperationRunning) {
            throw new MemoryBackupBusyError();
        }

        this.isOperationRunning = true;

        try {
            return await work();
        } finally {
            this.isOperationRunning = false;
        }
    }

    private async runScheduledIfDue(): Promise<void> {
        if (!this.isScheduleActive) {
            return;
        }

        if (this.isOperationRunning || this.startupBlockedReason !== undefined) {
            this.armScheduleTimer(this.backupIntervalMs);

            return;
        }

        const localBackups = await this.listLocalBackups();
        const newestRegular = localBackups.find(item => item.label !== 'pre-restore');
        const currentMs = this.now()
            .getTime();

        if (newestRegular !== undefined) {
            const ageMs = currentMs - Date.parse(newestRegular.createdAt);

            if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < this.backupIntervalMs) {
                const remainingMs = this.backupIntervalMs - ageMs;

                this.armScheduleTimer(remainingMs + 1_000);

                return;
            }
        }

        try {
            const result = await this.createBackup({ label: 'scheduled', uploadToDrive: true });

            if (result.drive.warning !== undefined) {
                this.log(`ai-memory backup: ${result.drive.warning}`);
            }
        } catch (error: unknown) {
            const reason = readErrorMessage(error, 'Unknown backup error.');

            this.log(`Scheduled ai-memory backup failed: ${reason}`);
        } finally {
            this.armScheduleTimer(this.backupIntervalMs);
        }
    }

    private async prepareBackupDirectory(): Promise<void> {
        await mkdir(this.backupDir, { recursive: true, mode: 0o700 });
        await chmod(this.backupDir, 0o700);
    }

    private buildCleanEnvironment(includeServerUrl: boolean): Record<string, string> {
        const base: Record<string, string> = {
            HOME: this.aiMemory.storeFolder(),
            PATH: AI_MEMORY_PATH,
        };

        if (includeServerUrl) {
            base.AI_MEMORY_SERVER_URL = this.aiMemory.serverBaseUrl();
            const token = this.aiMemory.readToken?.();

            if (token !== undefined) {
                base.AI_MEMORY_AUTH_TOKEN = token;
            }
        }

        return base;
    }

    private async chooseUniqueFileName(date: Date, label: MemoryBackupLabel, versionTag?: string): Promise<string> {
        const candidate = buildBackupFileName(date, label, versionTag);
        const existing = await this.listLocalBackups();
        const existingNameList = existing.map(item => item.fileName);
        const existingNames = new Set(existingNameList);

        if (!existingNames.has(candidate)) {
            return candidate;
        }

        const suffix = randomBytes(3)
            .toString('hex');

        return candidate.replace(/\.tar\.gz$/, `-${suffix}.tar.gz`);
    }

    private async performBackup(options: CreateBackupOptions): Promise<MemoryBackupResult> {
        const label = options.label ?? 'manual';
        const uploadToDrive = options.uploadToDrive ?? true;
        const ready = await this.aiMemory.waitUntilReady({ timeoutMs: READY_BEFORE_BACKUP_MS });

        if (ready === undefined) {
            throw new Error('ai-memory is not running yet, so a consistent backup cannot be created.');
        }

        await this.prepareBackupDirectory();

        const backupDate = this.now();
        const fileName = await this.chooseUniqueFileName(backupDate, label, options.versionTag);
        const tempToken = randomBytes(6)
            .toString('hex');
        const tempPath = join(this.backupDir, `.tmp-backup-${tempToken}.tar.gz`);
        const finalPath = join(this.backupDir, fileName);
        const args = [
            '--data-dir',
            this.aiMemory.storeFolder(),
            '--config',
            this.aiMemory.configFilePath(),
            'backup',
            '--to',
            tempPath,
        ];

        try {
            const env = this.buildCleanEnvironment(true);
            const binaryPath = this.aiMemory.getBinaryPath();

            await this.runCommand(binaryPath, args, env);
            await chmod(tempPath, 0o600);

            const validated = await validateBackupArchive(tempPath);

            await rename(tempPath, finalPath);
            await chmod(finalPath, 0o600);

            const protectedNames = [fileName, ...(options.protectedFileNames ?? [])];
            const rotatedFiles = await this.rotateLocalBackups(protectedNames);
            const driveOutcome = uploadToDrive
                ? await this.uploadToDriveIfConnected(finalPath, backupDate)
                : { status: 'skipped' as const };
            const result: MemoryBackupResult = {
                local: {
                    fileName,
                    sizeBytes: validated.sizeBytes,
                    createdAt: backupDate.toISOString(),
                    label,
                    isPreUpgrade: label === 'pre-upgrade',
                },
                drive: driveOutcome,
                rotatedFiles,
            };

            if (label !== 'pre-restore') {
                await this.saveLastResult(result);
            }

            return result;
        } catch (error: unknown) {
            await rm(tempPath, { force: true })
                .catch(() => undefined);

            throw error;
        }
    }

    private async uploadToDriveIfConnected(localPath: string, backupDate: Date): Promise<MemoryDriveUploadOutcome> {
        if (this.driveClient === undefined) {
            return { status: 'not_connected', warning: DRIVE_NOT_CONNECTED_WARNING };
        }

        const connection = await this.driveClient.connectionStatus();

        if (connection.status === 'not_connected') {
            return { status: 'not_connected', warning: DRIVE_NOT_CONNECTED_WARNING };
        }

        if (connection.status === 'auth_expired') {
            return { status: 'auth_expired', warning: DRIVE_AUTH_EXPIRED_WARNING };
        }

        try {
            const uploaded = await this.driveClient.uploadBackup(localPath, backupDate);

            return {
                status: 'uploaded',
                folderPath: uploaded.folderPath,
                fileId: uploaded.fileId,
                remoteSizeBytes: uploaded.remoteSizeBytes,
                ...(uploaded.md5Checksum === undefined ? {} : { md5Checksum: uploaded.md5Checksum }),
            };
        } catch (error: unknown) {
            const reason = readErrorMessage(error, 'Upload to Google Drive failed.');

            return {
                status: 'failed',
                warning: `Local backup saved, but the Google Drive upload failed: ${reason}`,
            };
        }
    }

    // Keeps the latest regular backups, always preserves the latest pre-upgrade backup, and bounds pre-restore snapshots.
    private async rotateLocalBackups(protectedFileNames: string[]): Promise<string[]> {
        const protectedSet = new Set(protectedFileNames);
        const all = await this.listLocalBackups();
        const regular = all.filter(item => item.label !== 'pre-upgrade' && item.label !== 'pre-restore');
        const preUpgrade = all.filter(item => item.label === 'pre-upgrade');
        const preRestore = all.filter(item => item.label === 'pre-restore');
        const toDelete = [
            ...regular.slice(this.maxLocalBackups),
            ...preUpgrade.slice(MAX_PRE_UPGRADE_BACKUPS),
            ...preRestore.slice(MAX_PRE_RESTORE_BACKUPS),
        ].filter(item => !protectedSet.has(item.fileName));
        const deletions = toDelete.map(async (item): Promise<string | undefined> => {
            try {
                const itemPath = join(this.backupDir, item.fileName);

                await rm(itemPath, { force: true });

                return item.fileName;
            } catch {
                return undefined;
            }
        });
        const settled = await Promise.all(deletions);

        return settled.filter((name): name is string => name !== undefined);
    }

    private async performRestore(source: RestoreBackupSource): Promise<MemoryRestoreResult> {
        await this.prepareBackupDirectory();

        let tempDir: string | undefined;
        let archivePath: string;
        let displayFileName: string;
        let sourceKind: 'local' | 'drive';

        try {
            if (source.kind === 'local') {
                if (!isValidBackupFileName(source.fileName)) {
                    throw new MemoryBackupValidationError('That backup file name is not valid.');
                }

                const resolvedDir = resolve(this.backupDir);
                const candidatePath = resolve(resolvedDir, source.fileName);

                if (!candidatePath.startsWith(`${resolvedDir}/`)) {
                    throw new MemoryBackupValidationError('That backup file name is not valid.');
                }

                try {
                    const fileStats = await stat(candidatePath);

                    if (!fileStats.isFile()) {
                        throw new MemoryBackupNotFoundError('That local backup was not found.');
                    }
                } catch (error: unknown) {
                    if (error instanceof MemoryBackupNotFoundError) {
                        throw error;
                    }

                    throw new MemoryBackupNotFoundError('That local backup was not found.');
                }

                archivePath = candidatePath;
                displayFileName = source.fileName;
                sourceKind = 'local';
            } else if (source.kind === 'drive') {
                if (this.driveClient === undefined) {
                    throw new MemoryBackupValidationError('Google Drive is not available on this server.');
                }

                const tempPrefix = join(this.backupDir, '.tmp-restore-');

                tempDir = await mkdtemp(tempPrefix);
                await chmod(tempDir, 0o700);
                const tempArchive = join(tempDir, 'drive-backup.tar.gz');
                const downloaded = await this.driveClient.downloadBackup(source.fileId, tempArchive);

                archivePath = tempArchive;
                displayFileName = downloaded.fileName;
                sourceKind = 'drive';
            } else {
                archivePath = source.archivePath;
                displayFileName = basename(source.archivePath);
                sourceKind = 'local';
            }

            try {
                await validateBackupArchive(archivePath);
            } catch (error: unknown) {
                const errorMessage = readErrorMessage(error, 'The backup archive is not valid.');

                throw new MemoryBackupValidationError(errorMessage);
            }

            const protectedLocalFile = source.kind === 'local' ? source.fileName : undefined;
            const safetyBackupFileName = await this.takeSafetySnapshotIfRunning(protectedLocalFile);

            await this.aiMemory.stopAndWait();

            const restoreArgs = [
                '--data-dir',
                this.aiMemory.storeFolder(),
                '--config',
                this.aiMemory.configFilePath(),
                'restore',
                '--from',
                archivePath,
                '--force',
            ];

            try {
                const restoreEnv = this.buildCleanEnvironment(false);
                const binaryPath = this.aiMemory.getBinaryPath();
                const storeFolder = this.aiMemory.storeFolder();
                const backupConfigCopy = join(storeFolder, 'config.toml.from-backup');

                await this.runCommand(binaryPath, restoreArgs, restoreEnv);
                // CloudBot manages config.toml itself, so any unreviewed backup config saved beside it is removed.
                await rm(backupConfigCopy, { force: true })
                    .catch(() => undefined);
            } finally {
                this.aiMemory.start();
            }

            const ready = await this.aiMemory.waitUntilReady({ timeoutMs: READY_AFTER_RESTORE_MS });
            const status = ready === undefined ? undefined : await this.readStatusSummary();

            if (ready !== undefined) {
                this.startupBlockedReason = undefined;
                const resolvedVersion = status?.version ?? await this.readCurrentBinaryVersion();

                if (resolvedVersion !== undefined && resolvedVersion !== '') {
                    await this.saveLastBinaryVersion(resolvedVersion);
                }
            }

            return {
                source: sourceKind,
                fileName: displayFileName,
                ...(safetyBackupFileName === undefined ? {} : { safetyBackupFileName }),
                isServiceReady: ready !== undefined,
                ...(status === undefined ? {} : { status }),
            };
        } finally {
            if (tempDir !== undefined) {
                await rm(tempDir, { recursive: true, force: true })
                    .catch(() => undefined);
            }
        }
    }

    private async takeSafetySnapshotIfRunning(protectedFileName?: string): Promise<string | undefined> {
        if (this.aiMemory.serverConfig() === undefined) {
            return undefined;
        }

        try {
            const safety = await this.performBackup({
                label: 'pre-restore',
                uploadToDrive: false,
                ...(protectedFileName === undefined ? {} : { protectedFileNames: [protectedFileName] }),
            });

            return safety.local.fileName;
        } catch (error: unknown) {
            const reason = readErrorMessage(error, 'Could not take a safety backup before restore.');

            this.log(`Could not save a safety backup before restore: ${reason}`);

            return undefined;
        }
    }

    private async readStatusSummary(): Promise<MemoryRestoreStatusSummary | undefined> {
        const args = [
            '--data-dir',
            this.aiMemory.storeFolder(),
            '--config',
            this.aiMemory.configFilePath(),
            'status',
            '--json',
        ];

        try {
            const env = this.buildCleanEnvironment(true);
            const binaryPath = this.aiMemory.getBinaryPath();
            const output = await this.runCommand(binaryPath, args, env);

            return parseStatusJson(output.stdout);
        } catch {
            return undefined;
        }
    }

    private async performPreStartCheck(): Promise<PreStartCheckResult> {
        const hasDatabase = await this.hasExistingDatabase();
        const currentVersion = await this.readCurrentBinaryVersion();

        if (!hasDatabase) {
            this.startupBlockedReason = undefined;

            if (currentVersion !== undefined) {
                await this.saveLastBinaryVersion(currentVersion);
            }

            return {
                canStart: true,
                action: 'fresh',
                ...(currentVersion === undefined ? {} : { currentVersion }),
            };
        }

        if (currentVersion === undefined) {
            const reason = 'Could not read the ai-memory binary version before startup, so ai-memory stayed off to protect the existing database.';

            this.startupBlockedReason = reason;
            this.log(`ai-memory pre-upgrade check failed: ${reason}`);

            return { canStart: false, action: 'blocked', reason };
        }

        const previousVersion = await this.readLastBinaryVersion();

        if (previousVersion === currentVersion) {
            this.startupBlockedReason = undefined;

            return {
                canStart: true,
                action: 'unchanged',
                currentVersion,
                previousVersion,
            };
        }

        const backupDate = this.now();
        let tempPath: string | undefined;

        try {
            await this.prepareBackupDirectory();

            const tempToken = randomBytes(6)
                .toString('hex');

            tempPath = join(this.backupDir, `.tmp-pre-upgrade-${tempToken}.tar.gz`);

            const storeFolder = this.aiMemory.storeFolder();
            const configPath = this.aiMemory.configFilePath();
            const snapshot = await this.createOfflineSnapshot({
                storeFolder,
                configPath,
                destinationPath: tempPath,
            });
            const versionTag = previousVersion ?? (snapshot.schemaVersion === undefined ? 'unknown' : `schema-v${String(snapshot.schemaVersion)}`);
            const fileName = await this.chooseUniqueFileName(backupDate, 'pre-upgrade', versionTag);
            const finalPath = join(this.backupDir, fileName);

            await rename(tempPath, finalPath);
            tempPath = undefined;
            await chmod(finalPath, 0o600);

            const rotatedFiles = await this.rotateLocalBackups([fileName]);
            const localRecord: LocalMemoryBackup = {
                fileName,
                sizeBytes: snapshot.sizeBytes,
                createdAt: backupDate.toISOString(),
                label: 'pre-upgrade',
                isPreUpgrade: true,
            };
            const initialResult: MemoryBackupResult = {
                local: localRecord,
                drive: { status: 'skipped' },
                rotatedFiles,
            };

            await this.saveLastResult(initialResult);
            await this.saveLastBinaryVersion(currentVersion);
            this.startupBlockedReason = undefined;
            this.log(`Saved pre-upgrade ai-memory backup ${fileName} before starting ai-memory ${currentVersion}.`);
            void this.uploadPreUpgradeInBackground(finalPath, backupDate, initialResult);

            return {
                canStart: true,
                action: 'backed_up',
                currentVersion,
                ...(previousVersion === undefined ? {} : { previousVersion }),
                backupFileName: fileName,
            };
        } catch (error: unknown) {
            if (tempPath !== undefined) {
                await rm(tempPath, { force: true })
                    .catch(() => undefined);
            }

            const detail = readErrorMessage(error, 'Unknown pre-upgrade backup error.');
            const reason = `ai-memory was kept stopped because the automatic pre-upgrade backup failed: ${detail}`;

            this.startupBlockedReason = reason;
            this.log(reason);

            return {
                canStart: false,
                action: 'blocked',
                currentVersion,
                ...(previousVersion === undefined ? {} : { previousVersion }),
                reason,
            };
        }
    }

    private async uploadPreUpgradeInBackground(localPath: string, backupDate: Date, baseResult: MemoryBackupResult): Promise<void> {
        try {
            const driveOutcome = await this.uploadToDriveIfConnected(localPath, backupDate);

            if (this.lastResultCache?.local.fileName === baseResult.local.fileName) {
                const updated: MemoryBackupResult = { ...baseResult, drive: driveOutcome };

                await this.saveLastResult(updated);
            }

            if (driveOutcome.warning !== undefined) {
                this.log(`ai-memory pre-upgrade backup: ${driveOutcome.warning}`);
            }
        } catch (error: unknown) {
            const reason = readErrorMessage(error, 'Google Drive upload failed.');

            this.log(`ai-memory pre-upgrade backup Drive upload failed: ${reason}`);
        }
    }

    private async hasExistingDatabase(): Promise<boolean> {
        const storeFolder = this.aiMemory.storeFolder();
        const dbPath = join(storeFolder, 'db', 'memory.sqlite');

        try {
            const dbStats = await stat(dbPath);

            return dbStats.isFile() && dbStats.size > 0;
        } catch {
            return false;
        }
    }

    // Calls only --version with a clean PATH and no data-dir so the binary never opens or migrates the database.
    private async readCurrentBinaryVersion(): Promise<string | undefined> {
        try {
            const binaryPath = this.aiMemory.getBinaryPath();
            const output = await this.runCommand(binaryPath, ['--version'], { PATH: AI_MEMORY_PATH });

            return parseBinaryVersion(output.stdout);
        } catch {
            return undefined;
        }
    }

    private async readLastBinaryVersion(): Promise<string | undefined> {
        if (this.settings !== undefined) {
            try {
                const saved = await this.settings.get(LAST_BINARY_VERSION_SETTING_KEY);
                const trimmed = saved?.trim() ?? '';

                return trimmed === '' ? undefined : trimmed;
            } catch {
                return undefined;
            }
        }

        try {
            const markerPath = join(this.backupDir, LAST_BINARY_VERSION_FILE);
            const raw = await readFile(markerPath, 'utf8');
            const trimmed = raw.trim();

            return trimmed === '' ? undefined : trimmed;
        } catch {
            return undefined;
        }
    }

    private async saveLastBinaryVersion(version: string): Promise<void> {
        if (this.settings !== undefined) {
            try {
                await this.settings.set(LAST_BINARY_VERSION_SETTING_KEY, version);
            } catch {
                // Keep going if persisting the version marker fails.
            }

            return;
        }

        try {
            await this.prepareBackupDirectory();
            const markerPath = join(this.backupDir, LAST_BINARY_VERSION_FILE);

            await writeFile(markerPath, `${version}\n`, { mode: 0o600 });
            await chmod(markerPath, 0o600);
        } catch {
            // Keep going if persisting the fallback marker file fails.
        }
    }

    private async saveLastResult(result: MemoryBackupResult): Promise<void> {
        this.lastResultCache = result;

        if (this.settings === undefined) {
            return;
        }

        try {
            const serialized = JSON.stringify(result);

            await this.settings.set(LAST_RESULT_SETTING_KEY, serialized);
        } catch {
            // Keep the in-memory cache even if persisting the summary fails.
        }
    }

    private async readLastResult(): Promise<MemoryBackupResult | undefined> {
        if (this.lastResultCache !== undefined) {
            return this.lastResultCache;
        }

        if (this.settings === undefined) {
            return undefined;
        }

        try {
            const saved = await this.settings.get(LAST_RESULT_SETTING_KEY);

            if (saved === undefined) {
                return undefined;
            }

            const parsed = JSON.parse(saved) as MemoryBackupResult;

            this.lastResultCache = parsed;

            return parsed;
        } catch {
            return undefined;
        }
    }
}

export {
    AiMemoryBackupService,
    DEFAULT_BACKUP_INTERVAL_MS,
    DEFAULT_MAX_LOCAL_BACKUPS,
    LAST_BINARY_VERSION_SETTING_KEY,
    LAST_RESULT_SETTING_KEY,
    MemoryBackupBusyError,
    MemoryBackupNotFoundError,
    MemoryBackupValidationError,
    buildBackupFileName,
    extractCommandErrorReason,
    isValidBackupFileName,
    parseBinaryVersion,
    parseStatusJson,
};
export type {
    AiMemoryBackupServiceOptions,
    CommandOutput,
    CreateBackupOptions,
    MemoryBackupSettingsStore,
    MemoryCommandRunner,
    MemoryDriveClient,
    MemoryServiceControl,
    OfflineSnapshotFunction,
    PreStartCheckResult,
    RestoreBackupSource,
};
