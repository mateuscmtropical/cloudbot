import { chmod, copyFile, lstat, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

import { checkConfigTomlHasNoSecrets, validateBackupArchive } from './memoryBackupArchive.ts';

// Creates a consistent, self-contained ai-memory backup archive offline BEFORE a new ai-memory binary starts.
// Never opens the live SQLite files for writing: copies db files to a private staging folder first,
// runs SQLite's online backup API to recover any uncheckpointed WAL frames into one clean db/memory.sqlite,
// verifies PRAGMA integrity_check, and packs only db/memory.sqlite, wiki/ and a verified clean config.toml.

const gzipAsync = promisify(gzip);
const TAR_BLOCK_SIZE = 512;
const MAX_USTAR_NAME_BYTES = 100;
const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;

interface OfflineMemorySnapshotOptions {
    storeFolder: string;
    configPath: string;
    destinationPath: string;
}

interface OfflineMemorySnapshotResult {
    schemaVersion?: number | undefined;
    sizeBytes: number;
    md5Checksum: string;
    entryCount: number;
}

interface TarInputEntry {
    archivePath: string;
    typeFlag: '0' | '5';
    mode: number;
    mtimeSeconds: number;
    content: Buffer;
}

function encodePaxPathRecord(pathValue: string): Buffer {
    const suffix = Buffer.from(` path=${pathValue}\n`, 'utf8');
    const guessText = String(suffix.length + 1);
    const guessDigits = guessText.length;
    const guessTotal = suffix.length + guessDigits;
    const guessTotalText = String(guessTotal);
    const finalTotal = guessTotalText.length === guessDigits ? guessTotal : suffix.length + guessDigits + 1;

    return Buffer.from(`${String(finalTotal)} path=${pathValue}\n`, 'utf8');
}

function formatOctal(value: number, width: number): string {
    const floored = Math.floor(value);
    const safeValue = Math.max(0, floored);
    const octal = safeValue.toString(8);

    return octal.padStart(width, '0');
}

function buildTarHeaderBlock(name: string, size: number, typeFlag: string, mode: number, mtimeSeconds: number): Buffer {
    const header = Buffer.alloc(TAR_BLOCK_SIZE, 0);
    const nameBytes = Buffer.from(name, 'utf8');
    const truncatedName = nameBytes.subarray(0, MAX_USTAR_NAME_BYTES);

    truncatedName.copy(header, 0);
    header.write(`${formatOctal(mode & 0o777, 7)}\0`, 100, 'ascii');
    header.write('0000000\0', 108, 'ascii');
    header.write('0000000\0', 116, 'ascii');
    header.write(`${formatOctal(size, 11)}\0`, 124, 'ascii');
    header.write(`${formatOctal(mtimeSeconds, 11)}\0`, 136, 'ascii');
    header.write('        ', 148, 'ascii');
    header.write(typeFlag, 156, 'ascii');
    header.write('ustar\0', 257, 'ascii');
    header.write('00', 263, 'ascii');

    let checksum = 0;

    // Fixed 512-byte POSIX tar header checksum over all header bytes.
    // eslint-disable-next-line no-restricted-syntax -- fixed 512-byte binary header checksum
    for (let index = 0; index < TAR_BLOCK_SIZE; index += 1) {
        checksum += header[index] ?? 0;
    }

    const checksumField = `${formatOctal(checksum, 6)}\0 `;

    header.write(checksumField, 148, 'ascii');

    return header;
}

function padTarContent(content: Buffer): Buffer[] {
    if (content.length === 0) {
        return [];
    }

    const remainder = content.length % TAR_BLOCK_SIZE;

    if (remainder === 0) {
        return [content];
    }

    const padding = Buffer.alloc(TAR_BLOCK_SIZE - remainder, 0);

    return [content, padding];
}

function encodeTarEntry(entry: TarInputEntry): Buffer[] {
    const chunks: Buffer[] = [];
    const pathBytes = Buffer.from(entry.archivePath, 'utf8');

    if (pathBytes.length > MAX_USTAR_NAME_BYTES) {
        const paxBody = encodePaxPathRecord(entry.archivePath);
        const paxHeader = buildTarHeaderBlock('PaxHeader/entry', paxBody.length, 'x', 0o644, entry.mtimeSeconds);

        chunks.push(paxHeader, ...padTarContent(paxBody));
    }

    const header = buildTarHeaderBlock(
        entry.archivePath,
        entry.content.length,
        entry.typeFlag,
        entry.mode,
        entry.mtimeSeconds,
    );

    chunks.push(header, ...padTarContent(entry.content));

    return chunks;
}

function isFileNotFoundError(error: unknown): boolean {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

// Returns false only when the source file does not exist. Any permission or I/O error on lstat or copyFile throws so
// an uncheckpointed WAL or rollback journal is never silently omitted from a pre-upgrade snapshot.
async function copyFileIfExists(sourcePath: string, targetPath: string): Promise<boolean> {
    let sourceStats;

    try {
        sourceStats = await lstat(sourcePath);
    } catch (error: unknown) {
        if (isFileNotFoundError(error)) {
            return false;
        }

        throw error;
    }

    if (!sourceStats.isFile()) {
        return false;
    }

    await copyFile(sourcePath, targetPath);

    return true;
}

async function collectWikiEntries(rootDir: string, archivePrefix: string): Promise<TarInputEntry[]> {
    let rootStats;

    try {
        rootStats = await lstat(rootDir);
    } catch {
        return [];
    }

    if (!rootStats.isDirectory()) {
        return [];
    }

    const rootEntry: TarInputEntry = {
        archivePath: `${archivePrefix}/`,
        typeFlag: '5',
        mode: 0o755,
        mtimeSeconds: Math.floor(rootStats.mtimeMs / 1000),
        content: Buffer.alloc(0),
    };
    const walk = async (currentDiskDir: string, currentArchivePrefix: string): Promise<TarInputEntry[]> => {
        const names = await readdir(currentDiskDir);
        const sortedNames = [...names].sort((left, right) => left.localeCompare(right));
        const perEntry = sortedNames.map(async (name): Promise<TarInputEntry[]> => {
            const diskPath = join(currentDiskDir, name);
            const archivePath = `${currentArchivePrefix}/${name}`;
            const entryStats = await lstat(diskPath);

            // Never follow symlinks or pack special files (FIFOs, sockets, device nodes).
            if (entryStats.isSymbolicLink()) {
                return [];
            }

            if (entryStats.isDirectory()) {
                const dirEntry: TarInputEntry = {
                    archivePath: `${archivePath}/`,
                    typeFlag: '5',
                    mode: 0o755,
                    mtimeSeconds: Math.floor(entryStats.mtimeMs / 1000),
                    content: Buffer.alloc(0),
                };
                const children = await walk(diskPath, archivePath);

                return [dirEntry, ...children];
            }

            if (!entryStats.isFile()) {
                return [];
            }

            const content = await readFile(diskPath);

            return [{
                archivePath,
                typeFlag: '0',
                mode: entryStats.mode & 0o777,
                mtimeSeconds: Math.floor(entryStats.mtimeMs / 1000),
                content,
            }];
        });
        const nested = await Promise.all(perEntry);

        return nested.flat();
    };
    const childEntries = await walk(rootDir, archivePrefix);

    return [rootEntry, ...childEntries];
}

function readSchemaVersionAndVerify(snapshotPath: string): number | undefined {
    const verifyDb = new DatabaseSync(snapshotPath, { readOnly: true });

    try {
        const integrityStmt = verifyDb.prepare('PRAGMA integrity_check');
        const integrityRow = integrityStmt.get() as Record<string, unknown> | undefined;
        const integrityValue = integrityRow === undefined ? undefined : Object.values(integrityRow)[0];

        if (integrityValue !== 'ok') {
            throw new Error('The staged ai-memory database snapshot failed SQLite integrity_check.');
        }

        try {
            const schemaStmt = verifyDb.prepare('SELECT MAX(version) AS max_version FROM refinery_schema_history');
            const schemaRow = schemaStmt.get() as Record<string, unknown> | undefined;
            const maxVersion = schemaRow?.max_version;

            return typeof maxVersion === 'number' && Number.isInteger(maxVersion) ? maxVersion : undefined;
        } catch {
            return undefined;
        }
    } finally {
        verifyDb.close();
    }
}

async function createConsistentSqliteCopy(liveDbPath: string, stagingDir: string): Promise<{ snapshotPath: string; schemaVersion?: number | undefined }> {
    const stagedSourcePath = join(stagingDir, 'source.sqlite');
    const snapshotPath = join(stagingDir, 'snapshot.sqlite');
    const copiedMain = await copyFileIfExists(liveDbPath, stagedSourcePath);

    if (!copiedMain) {
        throw new Error('No ai-memory database file was found to back up.');
    }

    const sidecarCopies = SQLITE_SIDECAR_SUFFIXES.map(suffix => copyFileIfExists(`${liveDbPath}${suffix}`, `${stagedSourcePath}${suffix}`));

    await Promise.all(sidecarCopies);

    const sourceDb = new DatabaseSync(stagedSourcePath);

    try {
        await sqliteBackup(sourceDb, snapshotPath);
    } finally {
        sourceDb.close();
    }

    const schemaVersion = readSchemaVersionAndVerify(snapshotPath);

    return {
        snapshotPath,
        ...(schemaVersion === undefined ? {} : { schemaVersion }),
    };
}

async function createOfflineMemoryBackupArchive(options: OfflineMemorySnapshotOptions): Promise<OfflineMemorySnapshotResult> {
    const parentDir = dirname(options.destinationPath);
    const stagingPrefix = join(parentDir, '.tmp-pre-upgrade-');
    const stagingDir = await mkdtemp(stagingPrefix);

    await chmod(stagingDir, 0o700);

    try {
        const liveDbPath = join(options.storeFolder, 'db', 'memory.sqlite');
        const { snapshotPath, schemaVersion } = await createConsistentSqliteCopy(liveDbPath, stagingDir);
        const snapshotBytes = await readFile(snapshotPath);
        const snapshotStats = await lstat(snapshotPath);
        const dbEntry: TarInputEntry = {
            archivePath: 'db/memory.sqlite',
            typeFlag: '0',
            mode: 0o600,
            mtimeSeconds: Math.floor(snapshotStats.mtimeMs / 1000),
            content: snapshotBytes,
        };
        const wikiDir = join(options.storeFolder, 'wiki');
        const wikiEntries = await collectWikiEntries(wikiDir, 'wiki');
        const entries: TarInputEntry[] = [...wikiEntries, dbEntry];

        try {
            const configStats = await lstat(options.configPath);

            if (configStats.isFile()) {
                const configBytes = await readFile(options.configPath);
                const configText = configBytes.toString('utf8');

                checkConfigTomlHasNoSecrets(configText);
                entries.push({
                    archivePath: 'config.toml',
                    typeFlag: '0',
                    mode: 0o600,
                    mtimeSeconds: Math.floor(configStats.mtimeMs / 1000),
                    content: configBytes,
                });
            }
        } catch (error: unknown) {
            if (error instanceof Error && error.message.includes('contains a secret')) {
                throw error;
            }
            // A missing config.toml is allowed because CloudBot recreates its own config on start.
        }

        const encodedChunks = entries.flatMap(encodeTarEntry);
        const endOfArchive = Buffer.alloc(TAR_BLOCK_SIZE * 2, 0);
        const tarBuffer = Buffer.concat([...encodedChunks, endOfArchive]);
        const compressed = await gzipAsync(tarBuffer);

        await writeFile(options.destinationPath, compressed, { mode: 0o600 });
        await chmod(options.destinationPath, 0o600);

        const validated = await validateBackupArchive(options.destinationPath);

        return {
            ...(schemaVersion === undefined ? {} : { schemaVersion }),
            sizeBytes: validated.sizeBytes,
            md5Checksum: validated.md5Checksum,
            entryCount: validated.entryNames.length,
        };
    } finally {
        await rm(stagingDir, { recursive: true, force: true })
            .catch(() => undefined);
    }
}

export { createOfflineMemoryBackupArchive, encodePaxPathRecord };
export type { OfflineMemorySnapshotOptions, OfflineMemorySnapshotResult };
