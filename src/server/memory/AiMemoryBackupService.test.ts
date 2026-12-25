import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    AiMemoryBackupService,
    LAST_BINARY_VERSION_SETTING_KEY,
    MemoryBackupBusyError,
    MemoryBackupNotFoundError,
    MemoryBackupValidationError,
    buildBackupFileName,
    extractCommandErrorReason,
    parseBinaryVersion,
    parseStatusJson,
} from './AiMemoryBackupService.ts';
import type { MemoryCommandRunner, MemoryDriveClient, MemoryServiceControl } from './AiMemoryBackupService.ts';
import { DRIVE_NOT_CONNECTED_WARNING } from './GoogleDriveBackupClient.ts';

const gzipAsync = promisify(gzip);

function buildTarHeader(name: string, size: number): Buffer {
    const header = Buffer.alloc(512, 0);

    header.write(name, 0, Math.min(name.length, 100), 'utf8');
    header.write('0000644\0', 100, 'ascii');
    header.write('0000000\0', 108, 'ascii');
    header.write('0000000\0', 116, 'ascii');
    header.write(`${size.toString(8)
        .padStart(11, '0')}\0`, 124, 'ascii');
    header.write('00000000000\0', 136, 'ascii');
    header.write('        ', 148, 'ascii');
    header.write('0', 156, 'ascii');
    header.write('ustar\0', 257, 'ascii');
    header.write('00', 263, 'ascii');

    let checksum = 0;

    // eslint-disable-next-line no-restricted-syntax -- fixed 512-byte tar header checksum
    for (let index = 0; index < 512; index += 1) {
        checksum += header[index] ?? 0;
    }

    header.write(`${checksum.toString(8)
        .padStart(6, '0')}\0 `, 148, 'ascii');

    return header;
}

async function createSampleArchive(destinationPath: string, extraEntries: { name: string; content: string }[] = []): Promise<void> {
    const entries = [
        { name: 'db/memory.sqlite', content: 'SQLite format 3\0sample' },
        { name: 'wiki/notes/sample.md', content: '# Sample\n' },
        { name: 'config.toml', content: 'embedding_provider = "none"\n' },
        ...extraEntries,
    ];
    const chunks: Buffer[] = [];

    entries.forEach((entry) => {
        const body = Buffer.from(entry.content, 'utf8');

        chunks.push(buildTarHeader(entry.name, body.length));
        chunks.push(body);
        const remainder = body.length % 512;

        if (remainder !== 0) {
            chunks.push(Buffer.alloc(512 - remainder, 0));
        }
    });
    chunks.push(Buffer.alloc(1024, 0));

    const compressed = await gzipAsync(Buffer.concat(chunks));

    await writeFile(destinationPath, compressed);
}

describe('AiMemoryBackupService', () => {
    let dataDir: string;
    let storeFolder: string;
    let configPath: string;
    let calls: { binaryPath: string; args: string[]; env: Record<string, string> }[];
    let isRunning: boolean;
    let stopAndWaitCalls: number;
    let startCalls: number;

    function createMemoryControl(): MemoryServiceControl {
        return {
            getBinaryPath: () => '/usr/local/bin/ai-memory',
            storeFolder: () => storeFolder,
            configFilePath: () => configPath,
            serverBaseUrl: () => 'http://127.0.0.1:9226',
            serverConfig: () => (isRunning ? { type: 'http', url: 'http://127.0.0.1:9226/mcp' } : undefined),
            waitUntilReady: () => Promise.resolve(isRunning ? { type: 'http', url: 'http://127.0.0.1:9226/mcp' } : undefined),
            start: () => {
                startCalls += 1;
                isRunning = true;
            },
            stopAndWait: () => {
                stopAndWaitCalls += 1;
                isRunning = false;

                return Promise.resolve();
            },
        };
    }

    function createCommandRunner(options: { backupExtraEntries?: { name: string; content: string }[] } = {}): MemoryCommandRunner {
        return async (binaryPath, args, env) => {
            calls.push({ binaryPath, args, env });

            if (args.includes('backup')) {
                const toIndex = args.indexOf('--to');
                const targetPath = args[toIndex + 1];

                if (targetPath !== undefined) {
                    await createSampleArchive(targetPath, options.backupExtraEntries);
                }

                return { stdout: 'wrote backup', stderr: '' };
            }

            if (args.includes('restore')) {
                return { stdout: 'restored', stderr: '' };
            }

            if (args.includes('status')) {
                return {
                    stdout: JSON.stringify({
                        version: '3.8.1',
                        counts: { pages_latest: 4, sessions: 2 },
                    }),
                    stderr: '',
                };
            }

            return { stdout: '', stderr: '' };
        };
    }

    beforeEach(async () => {
        dataDir = await mkdtemp(join(tmpdir(), 'cloudbot-mem-backup-'));
        storeFolder = join(dataDir, 'ai-memory');
        configPath = join(storeFolder, 'config.toml');
        calls = [];
        isRunning = true;
        stopAndWaitCalls = 0;
        startCalls = 0;
    });

    afterEach(async () => {
        await rm(dataDir, { recursive: true, force: true });
    });

    it('creates a consistent local backup, uploads to Google Drive and keeps clean child env', async () => {
        const uploadedPaths: string[] = [];
        const driveClient: MemoryDriveClient = {
            connectionStatus: () => Promise.resolve({ status: 'connected', token: 'fake-token' }),
            uploadBackup: async (localPath) => {
                uploadedPaths.push(localPath);
                const stats = await stat(localPath);

                return {
                    fileId: 'drive-id-1',
                    fileName: 'ai-memory-2026-12-24-030000.tar.gz',
                    folderPath: 'projects/cloudbot/backups/24-12-2026/ai-memory-backup',
                    remoteSizeBytes: stats.size,
                    md5Checksum: 'abc123',
                };
            },
            listBackups: () => Promise.resolve([]),
            downloadBackup: () => Promise.reject(new Error('not used')),
        };
        const service = new AiMemoryBackupService({
            dataDir,
            aiMemory: createMemoryControl(),
            driveClient,
            runCommand: createCommandRunner(),
            now: () => new Date('2026-12-24T03:00:00Z'),
        });

        const result = await service.createBackup();

        expect(result.local.fileName)
            .toBe('ai-memory-2026-12-24-030000.tar.gz');
        expect(result.local.sizeBytes)
            .toBeGreaterThan(0);
        expect(result.drive)
            .toEqual({
                status: 'uploaded',
                folderPath: 'projects/cloudbot/backups/24-12-2026/ai-memory-backup',
                fileId: 'drive-id-1',
                remoteSizeBytes: result.local.sizeBytes,
                md5Checksum: 'abc123',
            });
        expect(uploadedPaths)
            .toEqual([join(service.backupDirectory(), 'ai-memory-2026-12-24-030000.tar.gz')]);
        expect(calls[0]?.env)
            .toEqual({
                HOME: storeFolder,
                PATH: '/usr/local/bin:/usr/bin:/bin',
                AI_MEMORY_SERVER_URL: 'http://127.0.0.1:9226',
            });
    });

    it('keeps the local backup and warns clearly when Google Drive is not connected or upload fails', async () => {
        const disconnectedDrive: MemoryDriveClient = {
            connectionStatus: () => Promise.resolve({ status: 'not_connected', warning: DRIVE_NOT_CONNECTED_WARNING }),
            uploadBackup: () => Promise.reject(new Error('should not upload')),
            listBackups: () => Promise.resolve([]),
            downloadBackup: () => Promise.reject(new Error('not used')),
        };
        const failingDrive: MemoryDriveClient = {
            connectionStatus: () => Promise.resolve({ status: 'connected', token: 'fake-token' }),
            uploadBackup: () => Promise.reject(new Error('Google Drive upload size mismatch')),
            listBackups: () => Promise.resolve([]),
            downloadBackup: () => Promise.reject(new Error('not used')),
        };
        const serviceDisconnected = new AiMemoryBackupService({
            dataDir,
            aiMemory: createMemoryControl(),
            driveClient: disconnectedDrive,
            runCommand: createCommandRunner(),
            now: () => new Date('2026-12-24T03:00:00Z'),
        });
        const serviceFailing = new AiMemoryBackupService({
            dataDir,
            aiMemory: createMemoryControl(),
            driveClient: failingDrive,
            runCommand: createCommandRunner(),
            now: () => new Date('2026-12-24T04:00:00Z'),
        });

        const disconnectedResult = await serviceDisconnected.createBackup();
        const failedResult = await serviceFailing.createBackup();

        expect(disconnectedResult.drive.status)
            .toBe('not_connected');
        expect(disconnectedResult.drive.warning)
            .toBe(DRIVE_NOT_CONNECTED_WARNING);
        expect(existsSync(join(serviceDisconnected.backupDirectory(), disconnectedResult.local.fileName)))
            .toBe(true);

        expect(failedResult.drive.status)
            .toBe('failed');
        expect(failedResult.drive.warning)
            .toContain('size mismatch');
        expect(existsSync(join(serviceFailing.backupDirectory(), failedResult.local.fileName)))
            .toBe(true);
    });

    it('rotates old regular local backups while preserving the latest pre-upgrade backup', async () => {
        let step = 0;
        const service = new AiMemoryBackupService({
            dataDir,
            aiMemory: createMemoryControl(),
            maxLocalBackups: 2,
            runCommand: createCommandRunner(),
            now: () => {
                step += 1;

                return new Date(Date.UTC(2026, 11, 20 + step, 3, 0, 0));
            },
        });

        const preUpgrade = await service.createBackup({ label: 'pre-upgrade', versionTag: '3.5.0', uploadToDrive: false });
        const first = await service.createBackup({ uploadToDrive: false });

        await utimes(join(service.backupDirectory(), first.local.fileName), new Date('2026-12-21T03:00:00Z'), new Date('2026-12-21T03:00:00Z'));

        const second = await service.createBackup({ uploadToDrive: false });

        await utimes(join(service.backupDirectory(), second.local.fileName), new Date('2026-12-22T03:00:00Z'), new Date('2026-12-22T03:00:00Z'));

        const third = await service.createBackup({ uploadToDrive: false });

        await utimes(join(service.backupDirectory(), third.local.fileName), new Date('2026-12-23T03:00:00Z'), new Date('2026-12-23T03:00:00Z'));

        const remaining = await service.listLocalBackups();
        const names = remaining.map(item => item.fileName);

        expect(third.rotatedFiles)
            .toContain(first.local.fileName);
        expect(names)
            .toContain(preUpgrade.local.fileName);
        expect(names)
            .toContain(second.local.fileName);
        expect(names)
            .toContain(third.local.fileName);
        expect(names)
            .not.toContain(first.local.fileName);
    });

    it('refuses and deletes a backup archive that contains secrets in config.toml', async () => {
        const service = new AiMemoryBackupService({
            dataDir,
            aiMemory: createMemoryControl(),
            runCommand: createCommandRunner({
                backupExtraEntries: [{ name: 'config.toml', content: 'api_key = "sk-secret1234567890"\n' }],
            }),
            now: () => new Date('2026-12-24T03:00:00Z'),
        });

        await expect(service.createBackup({ uploadToDrive: false }))
            .rejects.toThrow('contains a secret');
        expect(await service.listLocalBackups())
            .toEqual([]);
    });

    it('stops ai-memory before restore, takes a safety snapshot, restores without --with-config and restarts', async () => {
        let nowTick = 0;
        const service = new AiMemoryBackupService({
            dataDir,
            aiMemory: createMemoryControl(),
            runCommand: createCommandRunner(),
            now: () => {
                nowTick += 1;

                return new Date(Date.UTC(2026, 11, 24, 3, nowTick, 0));
            },
        });

        const backup = await service.createBackup({ uploadToDrive: false });
        const restored = await service.restoreBackup({ kind: 'local', fileName: backup.local.fileName });

        expect(restored.source)
            .toBe('local');
        expect(restored.fileName)
            .toBe(backup.local.fileName);
        expect(restored.safetyBackupFileName)
            .toMatch(/^ai-memory-pre-restore-/);
        expect(restored.isServiceReady)
            .toBe(true);
        expect(restored.status)
            .toEqual({ pages: 4, sessions: 2, version: '3.8.1' });
        expect(stopAndWaitCalls)
            .toBe(1);
        expect(startCalls)
            .toBe(1);

        const restoreCall = calls.find(call => call.args.includes('restore'));

        expect(restoreCall?.args)
            .toContain('--force');
        expect(restoreCall?.args)
            .not.toContain('--with-config');
    });

    it('preserves the target local backup during pre-restore safety snapshot rotation', async () => {
        let nowTick = 0;
        const service = new AiMemoryBackupService({
            dataDir,
            aiMemory: createMemoryControl(),
            runCommand: createCommandRunner(),
            now: () => {
                nowTick += 1;

                return new Date(Date.UTC(2026, 11, 24, 3, nowTick, 0));
            },
        });

        const firstSnapshot = await service.createBackup({ label: 'pre-restore', uploadToDrive: false });

        await utimes(join(service.backupDirectory(), firstSnapshot.local.fileName), new Date('2026-12-24T01:00:00Z'), new Date('2026-12-24T01:00:00Z'));

        const secondSnapshot = await service.createBackup({ label: 'pre-restore', uploadToDrive: false });

        await utimes(join(service.backupDirectory(), secondSnapshot.local.fileName), new Date('2026-12-24T02:00:00Z'), new Date('2026-12-24T02:00:00Z'));

        // Restoring the oldest pre-restore snapshot triggers a 3rd pre-restore snapshot, and the target must survive rotation.
        const restored = await service.restoreBackup({ kind: 'local', fileName: firstSnapshot.local.fileName });

        expect(restored.fileName)
            .toBe(firstSnapshot.local.fileName);
        expect(existsSync(join(service.backupDirectory(), firstSnapshot.local.fileName)))
            .toBe(true);
    });

    it('rejects invalid local backup names and missing files without stopping ai-memory', async () => {
        const service = new AiMemoryBackupService({
            dataDir,
            aiMemory: createMemoryControl(),
            runCommand: createCommandRunner(),
        });

        await expect(service.restoreBackup({ kind: 'local', fileName: '../secret.tar.gz' }))
            .rejects.toBeInstanceOf(MemoryBackupValidationError);
        await expect(service.restoreBackup({ kind: 'local', fileName: 'ai-memory-2026-01-01-000000.tar.gz' }))
            .rejects.toBeInstanceOf(MemoryBackupNotFoundError);
        expect(stopAndWaitCalls)
            .toBe(0);
    });

    it('restores a backup downloaded from Google Drive and cleans up the temporary folder', async () => {
        const driveClient: MemoryDriveClient = {
            connectionStatus: () => Promise.resolve({ status: 'connected', token: 'fake-token' }),
            uploadBackup: () => Promise.reject(new Error('not used')),
            listBackups: () => Promise.resolve([]),
            downloadBackup: async (_fileId, destinationPath) => {
                await createSampleArchive(destinationPath);
                const stats = await stat(destinationPath);

                return { fileName: 'ai-memory-2026-12-24-030000.tar.gz', sizeBytes: stats.size };
            },
        };
        const service = new AiMemoryBackupService({
            dataDir,
            aiMemory: createMemoryControl(),
            driveClient,
            runCommand: createCommandRunner(),
        });

        const result = await service.restoreBackup({ kind: 'drive', fileId: 'drive-file-1' });

        expect(result.source)
            .toBe('drive');
        expect(result.fileName)
            .toBe('ai-memory-2026-12-24-030000.tar.gz');
        expect(result.isServiceReady)
            .toBe(true);
    });

    it('rejects concurrent backup operations with MemoryBackupBusyError', async () => {
        let markStarted!: () => void;
        let releaseFirst!: () => void;
        const started = new Promise<void>((resolve) => {
            markStarted = resolve;
        });
        const gate = new Promise<void>((resolve) => {
            releaseFirst = resolve;
        });
        const slowRunner: MemoryCommandRunner = async (_binaryPath, args) => {
            markStarted();
            await gate;
            const toIndex = args.indexOf('--to');
            const targetPath = args[toIndex + 1];

            if (targetPath !== undefined) {
                await createSampleArchive(targetPath);
            }

            return { stdout: '', stderr: '' };
        };
        const service = new AiMemoryBackupService({
            dataDir,
            aiMemory: createMemoryControl(),
            runCommand: slowRunner,
        });

        const first = service.createBackup({ uploadToDrive: false });

        await started;
        await expect(service.createBackup({ uploadToDrive: false }))
            .rejects.toBeInstanceOf(MemoryBackupBusyError);

        releaseFirst();
        await first;
    });

    it('parses backup filenames and ai-memory status JSON cleanly', () => {
        expect(buildBackupFileName(new Date('2026-12-24T03:05:09Z'), 'pre-upgrade', '3.5.0'))
            .toBe('ai-memory-pre-upgrade-3.5.0-2026-12-24-030509.tar.gz');
        expect(parseStatusJson('INFO log line\n{"version":"3.8.1","counts":{"pages_latest":7,"sessions":3}}'))
            .toEqual({ version: '3.8.1', pages: 7, sessions: 3 });
        expect(parseStatusJson('not json'))
            .toBeUndefined();
        expect(parseBinaryVersion('ai-memory 3.8.1\n'))
            .toBe('3.8.1');
        expect(parseBinaryVersion('unknown output'))
            .toBeUndefined();
        expect(extractCommandErrorReason({ stderr: '\u001b[2mINFO\u001b[0m\nError: refusing to restore: 1 other ai-memory process(es) running\n' }))
            .toBe('refusing to restore: 1 other ai-memory process(es) running');
    });

    it('takes an offline pre-upgrade backup before starting when an existing database has an older or unknown version', async () => {
        await mkdir(join(storeFolder, 'db'), { recursive: true });
        await mkdir(join(storeFolder, 'wiki', 'notes'), { recursive: true });
        await writeFile(configPath, 'embedding_provider = "none"\n');
        await writeFile(join(storeFolder, 'wiki', 'notes', 'sample.md'), '# Sample\n');

        const existingDb = new DatabaseSync(join(storeFolder, 'db', 'memory.sqlite'));

        existingDb.exec('CREATE TABLE refinery_schema_history (version INTEGER PRIMARY KEY);');
        existingDb.exec('INSERT INTO refinery_schema_history (version) VALUES (112);');
        existingDb.close();

        const storedSettings = new Map<string, string>();
        const settings = {
            get: (key: string) => Promise.resolve(storedSettings.get(key)),
            set: (key: string, value: string) => {
                storedSettings.set(key, value);

                return Promise.resolve();
            },
        };
        const versionCalls: string[][] = [];
        const service = new AiMemoryBackupService({
            dataDir,
            aiMemory: createMemoryControl(),
            settings,
            runCommand: (_binaryPath, args) => {
                versionCalls.push(args);

                if (args.includes('--version')) {
                    return Promise.resolve({ stdout: 'ai-memory 3.8.1\n', stderr: '' });
                }

                return Promise.reject(new Error(`Unexpected command before start: ${args.join(' ')}`));
            },
            now: () => new Date('2026-12-24T20:00:00Z'),
        });

        const firstCheck = await service.prepareBeforeStart();

        expect(firstCheck.canStart)
            .toBe(true);
        expect(firstCheck.action)
            .toBe('backed_up');
        expect(firstCheck.backupFileName)
            .toBe('ai-memory-pre-upgrade-schema-v112-2026-12-24-200000.tar.gz');
        expect(versionCalls)
            .toEqual([['--version']]);
        expect(storedSettings.get(LAST_BINARY_VERSION_SETTING_KEY))
            .toBe('3.8.1');
        expect(existsSync(join(service.backupDirectory(), firstCheck.backupFileName!)))
            .toBe(true);

        // A second startup with the same version skips taking another pre-upgrade backup.
        const secondCheck = await service.prepareBeforeStart();

        expect(secondCheck)
            .toEqual({ canStart: true, action: 'unchanged', currentVersion: '3.8.1', previousVersion: '3.8.1' });
    });

    it('blocks ai-memory startup and records startupBlockedReason when the pre-upgrade backup fails', async () => {
        await mkdir(join(storeFolder, 'db'), { recursive: true });
        await writeFile(join(storeFolder, 'db', 'memory.sqlite'), 'corrupt sqlite bytes');

        const storedSettings = new Map<string, string>([[LAST_BINARY_VERSION_SETTING_KEY, '3.5.0']]);
        const settings = {
            get: (key: string) => Promise.resolve(storedSettings.get(key)),
            set: (key: string, value: string) => {
                storedSettings.set(key, value);

                return Promise.resolve();
            },
        };
        const logs: string[] = [];
        const service = new AiMemoryBackupService({
            dataDir,
            aiMemory: createMemoryControl(),
            settings,
            runCommand: () => Promise.resolve({ stdout: 'ai-memory 3.8.1\n', stderr: '' }),
            log: (message) => {
                logs.push(message);
            },
        });

        const check = await service.prepareBeforeStart();

        expect(check.canStart)
            .toBe(false);
        expect(check.action)
            .toBe('blocked');
        expect(check.reason)
            .toContain('automatic pre-upgrade backup failed');
        // Version marker must stay at 3.5.0 so the next restart does not treat the upgrade as completed.
        expect(storedSettings.get(LAST_BINARY_VERSION_SETTING_KEY))
            .toBe('3.5.0');
        expect(logs.length)
            .toBeGreaterThan(0);

        const overview = await service.overview();

        expect(overview.startupBlockedReason)
            .toContain('automatic pre-upgrade backup failed');
    });

    it('blocks startup when the binary version cannot be read for an existing database', async () => {
        await mkdir(join(storeFolder, 'db'), { recursive: true });
        await writeFile(join(storeFolder, 'db', 'memory.sqlite'), 'SQLite format 3\0data');

        const service = new AiMemoryBackupService({
            dataDir,
            aiMemory: createMemoryControl(),
            runCommand: () => Promise.reject(new Error('cannot exec')),
            log: () => undefined,
        });
        const check = await service.prepareBeforeStart();

        expect(check.canStart)
            .toBe(false);
        expect(check.action)
            .toBe('blocked');
        expect(service.blockedReason())
            .toContain('Could not read the ai-memory binary version');
    });

    it('starts cleanly without a pre-upgrade backup on a fresh store with no database yet', async () => {
        const storedSettings = new Map<string, string>();
        const service = new AiMemoryBackupService({
            dataDir,
            aiMemory: createMemoryControl(),
            settings: {
                get: (key: string) => Promise.resolve(storedSettings.get(key)),
                set: (key: string, value: string) => {
                    storedSettings.set(key, value);

                    return Promise.resolve();
                },
            },
            runCommand: () => Promise.resolve({ stdout: 'ai-memory 3.8.1\n', stderr: '' }),
        });

        const check = await service.prepareBeforeStart();

        expect(check)
            .toEqual({ canStart: true, action: 'fresh', currentVersion: '3.8.1' });
        expect(storedSettings.get(LAST_BINARY_VERSION_SETTING_KEY))
            .toBe('3.8.1');
        expect(await service.listLocalBackups())
            .toEqual([]);
    });

    it('keeps the binary version recorded when restore succeeds but status JSON has no version', async () => {
        const storedSettings = new Map<string, string>([[LAST_BINARY_VERSION_SETTING_KEY, '3.8.1']]);
        const service = new AiMemoryBackupService({
            dataDir,
            aiMemory: createMemoryControl(),
            settings: {
                get: (key: string) => Promise.resolve(storedSettings.get(key)),
                set: (key: string, value: string) => {
                    storedSettings.set(key, value);

                    return Promise.resolve();
                },
            },
            runCommand: async (_binaryPath, args) => {
                if (args.includes('backup')) {
                    const toIndex = args.indexOf('--to');
                    const targetPath = args[toIndex + 1];

                    if (targetPath !== undefined) {
                        await createSampleArchive(targetPath);
                    }

                    return { stdout: '', stderr: '' };
                }

                if (args.includes('restore')) {
                    return { stdout: 'restored', stderr: '' };
                }

                if (args.includes('status')) {
                    return { stdout: 'invalid status output', stderr: '' };
                }

                if (args.includes('--version')) {
                    return { stdout: 'ai-memory 3.8.1\n', stderr: '' };
                }

                return { stdout: '', stderr: '' };
            },
        });

        const backup = await service.createBackup({ uploadToDrive: false });

        await service.restoreBackup({ kind: 'local', fileName: backup.local.fileName });

        expect(storedSettings.get(LAST_BINARY_VERSION_SETTING_KEY))
            .toBe('3.8.1');
    });

    it('persists and reloads the last backup summary from settings', async () => {
        const stored = new Map<string, string>();
        const settings = {
            get: (key: string) => Promise.resolve(stored.get(key)),
            set: (key: string, value: string) => {
                stored.set(key, value);

                return Promise.resolve();
            },
        };
        const firstService = new AiMemoryBackupService({
            dataDir,
            aiMemory: createMemoryControl(),
            settings,
            runCommand: createCommandRunner(),
            now: () => new Date('2026-12-24T03:00:00Z'),
        });

        await firstService.createBackup({ uploadToDrive: false });

        const secondService = new AiMemoryBackupService({
            dataDir,
            aiMemory: createMemoryControl(),
            settings,
            runCommand: createCommandRunner(),
        });
        const overview = await secondService.overview();

        expect(overview.lastResult?.local.fileName)
            .toBe('ai-memory-2026-12-24-030000.tar.gz');
        expect(overview.driveWarning)
            .not.toContain('Local backup saved.');
    });

    it('runs consecutive scheduled backups without skipping cycles', async () => {
        let backupCount = 0;
        let currentMs = Date.UTC(2026, 11, 24, 3, 0, 0);
        const baseRunner = createCommandRunner();
        const service = new AiMemoryBackupService({
            dataDir,
            aiMemory: createMemoryControl(),
            initialDelayMs: 10,
            backupIntervalMs: 30,
            runCommand: async (binaryPath, args, env) => {
                const output = await baseRunner(binaryPath, args, env);

                backupCount += 1;
                currentMs += 60 * 1000;

                return output;
            },
            now: () => new Date(currentMs),
        });

        service.startSchedule();

        await vi.waitFor(async () => {
            const backups = await service.listLocalBackups();

            expect(backupCount)
                .toBeGreaterThanOrEqual(2);
            expect(backups.length)
                .toBeGreaterThanOrEqual(2);
        }, { timeout: 2_000 });
        service.stopSchedule();
    });
});
