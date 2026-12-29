import { readFile, stat, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';

import type { DriveMemoryBackup, MemoryDriveConnectionStatus } from '../../shared/memoryBackupTypes.ts';
import { findGoogleApp } from '../../shared/googleApps.ts';
import type { ConnectedAppSummary } from '../../shared/connectedApps.ts';
import { MAX_ARCHIVE_BYTES, computeBufferMd5 } from './memoryBackupArchive.ts';

// Uploads, lists and downloads ai-memory backups in the owner's Google Drive under
// projects/cloudbot/backups/<DD-MM-YYYY>/ai-memory-backup using the server's OAuth token for google-drive.

const GOOGLE_DRIVE_APP_NAME = 'google-drive';
const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3/files';
const ALLOWED_UPLOAD_ORIGIN = 'https://www.googleapis.com/';
const FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder';
const GZIP_MIME_TYPE = 'application/gzip';
const DRIVE_ROOT_SEGMENTS = ['projects', 'cloudbot', 'backups'] as const;
const DRIVE_SUBJECT_FOLDER = 'ai-memory-backup';
const DATE_FOLDER_PATTERN = /^\d{2}-\d{2}-\d{4}$/;
const BACKUP_FILE_PATTERN = /^ai-memory-[a-z0-9._-]+\.tar\.gz$/i;
const DRIVE_ID_PATTERN = /^[A-Za-z0-9_-]{4,128}$/;
const REQUEST_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 120_000;
const MAX_DATE_FOLDERS_LISTED = 30;

type DriveFetchFunction = (url: string, init: RequestInit) => Promise<Response>;

interface DriveAppsReader {
    list: () => Promise<ConnectedAppSummary[]>;
    googleAccessToken: (serverName: string) => Promise<string | undefined>;
}

interface GoogleDriveBackupClientOptions {
    connectedApps: DriveAppsReader;
    fetchFunction?: DriveFetchFunction | undefined;
    now?: (() => Date) | undefined;
}

interface DriveUploadResult {
    fileId: string;
    fileName: string;
    folderPath: string;
    remoteSizeBytes: number;
    md5Checksum?: string | undefined;
}

interface DriveDownloadResult {
    fileName: string;
    sizeBytes: number;
    md5Checksum?: string | undefined;
}

interface DriveFileItem {
    id: string;
    name: string;
    size?: string | undefined;
    md5Checksum?: string | undefined;
    createdTime?: string | undefined;
    modifiedTime?: string | undefined;
    trashed?: boolean | undefined;
}

const DRIVE_NOT_CONNECTED_STATUS_WARNING = 'Google Drive is not connected. Backups are saved locally only until you connect Google Drive.';
const DRIVE_AUTH_EXPIRED_STATUS_WARNING = 'Your Google Drive sign-in expired. Reconnect Google Drive in Connect apps to upload backups.';
const DRIVE_NOT_CONNECTED_WARNING = 'Local backup saved. Google Drive is not connected, so no external copy was uploaded.';
const DRIVE_AUTH_EXPIRED_WARNING = 'Local backup saved. Your Google Drive sign-in expired, so no external copy was uploaded. Reconnect Google Drive in Connect apps.';

function padTwo(value: number): string {
    return String(value)
        .padStart(2, '0');
}

function formatDriveDateFolder(date: Date): string {
    const utcDay = date.getUTCDate();
    const day = padTwo(utcDay);
    const utcMonth = date.getUTCMonth() + 1;
    const month = padTwo(utcMonth);
    const utcYear = date.getUTCFullYear();
    const year = String(utcYear);

    return `${day}-${month}-${year}`;
}

function buildDriveBackupFolderSegments(date: Date): string[] {
    const dateFolder = formatDriveDateFolder(date);

    return [...DRIVE_ROOT_SEGMENTS, dateFolder, DRIVE_SUBJECT_FOLDER];
}

function buildDriveBackupFolderPath(date: Date): string {
    const segments = buildDriveBackupFolderSegments(date);

    return segments.join('/');
}

function escapeDriveQueryValue(value: string): string {
    const escapedBackslash = value.replaceAll('\\', '\\\\');

    return escapedBackslash.replaceAll('\'', '\\\'');
}

function isDriveFileItem(value: unknown): value is DriveFileItem {
    if (typeof value !== 'object' || value === null) {
        return false;
    }

    const record = value as Record<string, unknown>;

    return typeof record.id === 'string' && typeof record.name === 'string';
}

function readDriveFilesList(body: unknown): DriveFileItem[] {
    if (typeof body !== 'object' || body === null) {
        return [];
    }

    const filesValue = (body as Record<string, unknown>).files;

    if (!Array.isArray(filesValue)) {
        return [];
    }

    return filesValue.filter(isDriveFileItem);
}

function parseRemoteSize(rawSize: string | undefined): number | undefined {
    if (rawSize === undefined || !/^\d+$/.test(rawSize)) {
        return undefined;
    }

    const parsed = Number(rawSize);

    return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function defaultFetch(url: string, init: RequestInit): Promise<Response> {
    return fetch(url, init);
}

class GoogleDriveBackupClient {
    private readonly connectedApps: DriveAppsReader;
    private readonly fetchFunction: DriveFetchFunction;
    private readonly now: () => Date;

    constructor(options: GoogleDriveBackupClientOptions) {
        this.connectedApps = options.connectedApps;
        this.fetchFunction = options.fetchFunction ?? defaultFetch;
        this.now = options.now ?? (() => new Date());
    }

    async connectionStatus(): Promise<{ status: MemoryDriveConnectionStatus; warning?: string | undefined; token?: string | undefined }> {
        const apps = await this.connectedApps.list();
        const driveApps = apps.filter(app => findGoogleApp(app.name, app.url, app.catalogName)?.serverName === GOOGLE_DRIVE_APP_NAME);
        const driveApp = driveApps.find(app => app.name === GOOGLE_DRIVE_APP_NAME && app.status === 'connected')
            ?? driveApps.find(app => app.status === 'connected')
            ?? driveApps[0];

        if (driveApp === undefined) {
            return { status: 'not_connected', warning: DRIVE_NOT_CONNECTED_STATUS_WARNING };
        }

        if (driveApp.status === 'needs_token') {
            return { status: 'auth_expired', warning: DRIVE_AUTH_EXPIRED_STATUS_WARNING };
        }

        if (driveApp.status !== 'connected') {
            return { status: 'not_connected', warning: DRIVE_NOT_CONNECTED_STATUS_WARNING };
        }

        const token = await this.connectedApps.googleAccessToken(driveApp.name);

        if (token === undefined) {
            return { status: 'auth_expired', warning: DRIVE_AUTH_EXPIRED_STATUS_WARNING };
        }

        return { status: 'connected', token };
    }

    async uploadBackup(localPath: string, backupDate?: Date): Promise<DriveUploadResult> {
        const connection = await this.connectionStatus();

        if (connection.token === undefined) {
            throw new Error(connection.warning ?? DRIVE_NOT_CONNECTED_WARNING);
        }

        const fileStats = await stat(localPath);
        const localSize = fileStats.size;

        if (!fileStats.isFile() || localSize <= 0 || localSize > MAX_ARCHIVE_BYTES) {
            throw new Error('The local backup file is empty or too large to upload.');
        }

        const fileBytes = await readFile(localPath);
        const localMd5 = computeBufferMd5(fileBytes);
        const targetDate = backupDate ?? this.now();
        const segments = buildDriveBackupFolderSegments(targetDate);
        const folderPath = segments.join('/');
        const folderId = await this.ensureFolderChain(connection.token, segments);
        const fileName = basename(localPath);
        const uploadSessionUrl = await this.initiateResumableUpload(connection.token, folderId, fileName, localSize);
        const uploaded = await this.sendResumableBytes(connection.token, uploadSessionUrl, fileBytes, localSize);
        const remoteSize = parseRemoteSize(uploaded.size);

        if (remoteSize === undefined || remoteSize !== localSize) {
            throw new Error(`Google Drive upload size mismatch: expected ${String(localSize)} bytes, got ${String(remoteSize ?? 'unknown')}.`);
        }

        if (uploaded.md5Checksum !== undefined && uploaded.md5Checksum.toLowerCase() !== localMd5.toLowerCase()) {
            throw new Error('Google Drive upload checksum mismatch.');
        }

        return {
            fileId: uploaded.id,
            fileName: uploaded.name,
            folderPath,
            remoteSizeBytes: remoteSize,
            ...(uploaded.md5Checksum === undefined ? {} : { md5Checksum: uploaded.md5Checksum }),
        };
    }

    async listBackups(): Promise<DriveMemoryBackup[]> {
        const connection = await this.connectionStatus();

        if (connection.token === undefined) {
            return [];
        }

        const backupsRootId = await this.findFolderChain(connection.token, [...DRIVE_ROOT_SEGMENTS]);

        if (backupsRootId === undefined) {
            return [];
        }

        const dateFolders = await this.listChildFolders(connection.token, backupsRootId, MAX_DATE_FOLDERS_LISTED);
        const validDateFolders = dateFolders.filter(folder => DATE_FOLDER_PATTERN.test(folder.name));
        const perDateReads = validDateFolders.map(folder => this.listBackupsInDateFolder(connection.token ?? '', folder));
        const grouped = await Promise.all(perDateReads);
        const flattened = grouped.flat();

        return flattened.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    }

    async downloadBackup(fileId: string, destinationPath: string): Promise<DriveDownloadResult> {
        if (!DRIVE_ID_PATTERN.test(fileId)) {
            throw new Error('The Google Drive file id is not valid.');
        }

        const connection = await this.connectionStatus();

        if (connection.token === undefined) {
            throw new Error(connection.warning ?? DRIVE_NOT_CONNECTED_WARNING);
        }

        const metadata = await this.readFileMetadata(connection.token, fileId);

        if (metadata.trashed === true) {
            throw new Error('That Google Drive backup file is in the trash.');
        }

        if (!BACKUP_FILE_PATTERN.test(metadata.name)) {
            throw new Error('That Google Drive file is not a valid ai-memory backup archive.');
        }

        const expectedSize = parseRemoteSize(metadata.size);

        if (expectedSize === undefined || expectedSize <= 0 || expectedSize > MAX_ARCHIVE_BYTES) {
            throw new Error('That Google Drive backup file has an invalid size.');
        }

        const encodedId = encodeURIComponent(fileId);
        const downloadUrl = `${DRIVE_API_BASE}/${encodedId}?alt=media`;
        const response = await this.fetchFunction(downloadUrl, {
            method: 'GET',
            headers: { authorization: `Bearer ${connection.token}` },
            redirect: 'manual',
            signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
        });

        if (!response.ok) {
            await response.body?.cancel();

            throw new Error(`Could not download the backup from Google Drive (HTTP ${String(response.status)}).`);
        }

        const rawBytes = await response.arrayBuffer();
        const bytes = Buffer.from(rawBytes);

        if (bytes.length !== expectedSize) {
            throw new Error(`Downloaded backup size mismatch: expected ${String(expectedSize)} bytes, got ${String(bytes.length)}.`);
        }

        if (metadata.md5Checksum !== undefined) {
            const actualMd5 = computeBufferMd5(bytes);

            if (actualMd5.toLowerCase() !== metadata.md5Checksum.toLowerCase()) {
                throw new Error('Downloaded backup checksum did not match Google Drive.');
            }
        }

        await writeFile(destinationPath, bytes, { mode: 0o600 });

        return {
            fileName: metadata.name,
            sizeBytes: bytes.length,
            ...(metadata.md5Checksum === undefined ? {} : { md5Checksum: metadata.md5Checksum }),
        };
    }

    private async listBackupsInDateFolder(token: string, dateFolder: DriveFileItem): Promise<DriveMemoryBackup[]> {
        const subjectFolderId = await this.findFolder(token, dateFolder.id, DRIVE_SUBJECT_FOLDER);

        if (subjectFolderId === undefined) {
            return [];
        }

        const query = `'${escapeDriveQueryValue(subjectFolderId)}' in parents and mimeType != '${FOLDER_MIME_TYPE}' and trashed = false`;
        const params = new URLSearchParams({
            q: query,
            fields: 'files(id,name,size,md5Checksum,createdTime,modifiedTime)',
            spaces: 'drive',
            orderBy: 'createdTime desc',
            pageSize: '20',
        });
        const queryString = params.toString();
        const items = await this.queryFiles(token, `${DRIVE_API_BASE}?${queryString}`);
        const folderPath = `${DRIVE_ROOT_SEGMENTS.join('/')}/${dateFolder.name}/${DRIVE_SUBJECT_FOLDER}`;

        return items
            .filter(item => BACKUP_FILE_PATTERN.test(item.name))
            .map((item): DriveMemoryBackup => {
                const sizeBytes = parseRemoteSize(item.size) ?? 0;
                const createdAt = item.createdTime ?? item.modifiedTime ?? '';

                return {
                    fileId: item.id,
                    fileName: item.name,
                    sizeBytes,
                    dateFolder: dateFolder.name,
                    folderPath,
                    createdAt,
                    ...(item.md5Checksum === undefined ? {} : { md5Checksum: item.md5Checksum }),
                };
            });
    }

    private async ensureFolderChain(token: string, segments: string[]): Promise<string> {
        const walk = async (parentId: string, remaining: string[]): Promise<string> => {
            const [head, ...tail] = remaining;

            if (head === undefined) {
                return parentId;
            }

            const existing = await this.findFolder(token, parentId, head);
            const nextId = existing ?? await this.createFolder(token, parentId, head);

            return walk(nextId, tail);
        };

        return walk('root', segments);
    }

    private async findFolderChain(token: string, segments: string[]): Promise<string | undefined> {
        const walk = async (parentId: string, remaining: string[]): Promise<string | undefined> => {
            const [head, ...tail] = remaining;

            if (head === undefined) {
                return parentId;
            }

            const existing = await this.findFolder(token, parentId, head);

            if (existing === undefined) {
                return undefined;
            }

            return walk(existing, tail);
        };

        return walk('root', segments);
    }

    private async findFolder(token: string, parentId: string, name: string): Promise<string | undefined> {
        const escapedName = escapeDriveQueryValue(name);
        const escapedParent = escapeDriveQueryValue(parentId);
        const query = `mimeType = '${FOLDER_MIME_TYPE}' and name = '${escapedName}' and '${escapedParent}' in parents and trashed = false`;
        const params = new URLSearchParams({
            q: query,
            fields: 'files(id,name)',
            spaces: 'drive',
            pageSize: '5',
        });
        const queryString = params.toString();
        const files = await this.queryFiles(token, `${DRIVE_API_BASE}?${queryString}`);

        return files[0]?.id;
    }

    private async listChildFolders(token: string, parentId: string, pageSize: number): Promise<DriveFileItem[]> {
        const escapedParent = escapeDriveQueryValue(parentId);
        const query = `mimeType = '${FOLDER_MIME_TYPE}' and '${escapedParent}' in parents and trashed = false`;
        const params = new URLSearchParams({
            q: query,
            fields: 'files(id,name,createdTime)',
            spaces: 'drive',
            orderBy: 'createdTime desc',
            pageSize: String(pageSize),
        });
        const queryString = params.toString();

        return this.queryFiles(token, `${DRIVE_API_BASE}?${queryString}`);
    }

    private async createFolder(token: string, parentId: string, name: string): Promise<string> {
        const body = JSON.stringify({ name, mimeType: FOLDER_MIME_TYPE, parents: [parentId] });
        const response = await this.fetchFunction(`${DRIVE_API_BASE}?fields=id,name`, {
            method: 'POST',
            headers: {
                'authorization': `Bearer ${token}`,
                'content-type': 'application/json; charset=UTF-8',
                'accept': 'application/json',
            },
            body,
            redirect: 'manual',
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });

        if (!response.ok) {
            await response.body?.cancel();

            throw new Error(`Could not create the Google Drive folder "${name}" (HTTP ${String(response.status)}).`);
        }

        const parsed: unknown = await response.json();

        if (!isDriveFileItem(parsed)) {
            throw new Error(`Google Drive returned an invalid folder response for "${name}".`);
        }

        return parsed.id;
    }

    private async initiateResumableUpload(token: string, folderId: string, fileName: string, sizeBytes: number): Promise<string> {
        const metadataBody = JSON.stringify({ name: fileName, parents: [folderId] });
        const response = await this.fetchFunction(`${DRIVE_UPLOAD_BASE}?uploadType=resumable&fields=id,name,size,md5Checksum`, {
            method: 'POST',
            headers: {
                'authorization': `Bearer ${token}`,
                'content-type': 'application/json; charset=UTF-8',
                'x-upload-content-type': GZIP_MIME_TYPE,
                'x-upload-content-length': String(sizeBytes),
            },
            body: metadataBody,
            redirect: 'manual',
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });

        if (!response.ok) {
            await response.body?.cancel();

            throw new Error(`Could not start the Google Drive upload (HTTP ${String(response.status)}).`);
        }

        const location = response.headers.get('location');

        await response.body?.cancel();

        if (location === null || !location.startsWith(ALLOWED_UPLOAD_ORIGIN)) {
            throw new Error('Google Drive returned an invalid upload session URL.');
        }

        return location;
    }

    private async sendResumableBytes(token: string, sessionUrl: string, bytes: Buffer, sizeBytes: number): Promise<DriveFileItem> {
        const response = await this.fetchFunction(sessionUrl, {
            method: 'PUT',
            headers: {
                'authorization': `Bearer ${token}`,
                'content-type': GZIP_MIME_TYPE,
                'content-length': String(sizeBytes),
            },
            body: new Uint8Array(bytes),
            redirect: 'manual',
            signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
        });

        if (!response.ok) {
            await response.body?.cancel();

            throw new Error(`Google Drive upload failed (HTTP ${String(response.status)}).`);
        }

        const parsed: unknown = await response.json();

        if (!isDriveFileItem(parsed)) {
            throw new Error('Google Drive returned an invalid upload response.');
        }

        return parsed;
    }

    private async readFileMetadata(token: string, fileId: string): Promise<DriveFileItem> {
        const encodedId = encodeURIComponent(fileId);
        const url = `${DRIVE_API_BASE}/${encodedId}?fields=id,name,size,md5Checksum,trashed`;
        const response = await this.fetchFunction(url, {
            method: 'GET',
            headers: {
                authorization: `Bearer ${token}`,
                accept: 'application/json',
            },
            redirect: 'manual',
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });

        if (!response.ok) {
            await response.body?.cancel();

            throw new Error(`Could not inspect the Google Drive backup file (HTTP ${String(response.status)}).`);
        }

        const parsed: unknown = await response.json();

        if (!isDriveFileItem(parsed)) {
            throw new Error('Google Drive returned invalid file metadata.');
        }

        return parsed;
    }

    private async queryFiles(token: string, url: string): Promise<DriveFileItem[]> {
        const response = await this.fetchFunction(url, {
            method: 'GET',
            headers: {
                authorization: `Bearer ${token}`,
                accept: 'application/json',
            },
            redirect: 'manual',
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });

        if (!response.ok) {
            await response.body?.cancel();

            throw new Error(`Google Drive request failed (HTTP ${String(response.status)}).`);
        }

        const parsed: unknown = await response.json();

        return readDriveFilesList(parsed);
    }
}

export {
    DRIVE_AUTH_EXPIRED_STATUS_WARNING,
    DRIVE_AUTH_EXPIRED_WARNING,
    DRIVE_NOT_CONNECTED_STATUS_WARNING,
    DRIVE_NOT_CONNECTED_WARNING,
    GOOGLE_DRIVE_APP_NAME,
    GoogleDriveBackupClient,
    buildDriveBackupFolderPath,
    buildDriveBackupFolderSegments,
    formatDriveDateFolder,
};
export type { DriveAppsReader, DriveDownloadResult, DriveFetchFunction, DriveUploadResult, GoogleDriveBackupClientOptions };
