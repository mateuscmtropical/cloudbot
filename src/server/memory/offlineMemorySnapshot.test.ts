import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { validateBackupArchive } from './memoryBackupArchive.ts';
import { createOfflineMemoryBackupArchive, encodePaxPathRecord } from './offlineMemorySnapshot.ts';

async function sha256File(filePath: string): Promise<string> {
    const bytes = await readFile(filePath);

    return createHash('sha256')
        .update(bytes)
        .digest('hex');
}

describe('createOfflineMemoryBackupArchive', () => {
    let tempDir: string;
    let storeFolder: string;
    let configPath: string;
    let archivePath: string;

    beforeEach(async () => {
        tempDir = await mkdtemp(join(tmpdir(), 'cloudbot-offline-snap-'));
        storeFolder = join(tempDir, 'ai-memory');
        configPath = join(storeFolder, 'config.toml');
        archivePath = join(tempDir, 'pre-upgrade.tar.gz');
        await mkdir(join(storeFolder, 'db'), { recursive: true });
        await mkdir(join(storeFolder, 'wiki', 'notes'), { recursive: true });
        await writeFile(configPath, 'embedding_provider = "none"\n');
    });

    afterEach(async () => {
        await rm(tempDir, { recursive: true, force: true });
    });

    it('captures uncheckpointed WAL data cleanly without modifying live db bytes and skips excluded dirs and symlinks', async () => {
        const liveDbPath = join(storeFolder, 'db', 'memory.sqlite');
        const liveDb = new DatabaseSync(liveDbPath);

        liveDb.exec('PRAGMA journal_mode = WAL;');
        liveDb.exec('CREATE TABLE refinery_schema_history (version INTEGER PRIMARY KEY);');
        liveDb.exec('INSERT INTO refinery_schema_history (version) VALUES (112);');
        liveDb.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);');
        liveDb.exec('INSERT INTO notes (body) VALUES (\'stored-in-wal\');');
        // Keep the connection open briefly? Close without forced truncate checkpoint so WAL stays exercised.
        liveDb.close();

        const longFileName = `${'a'.repeat(110)}.md`;

        await writeFile(join(storeFolder, 'wiki', 'notes', longFileName), '# Long path note\n');
        await symlink('/etc/hosts', join(storeFolder, 'wiki', 'notes', 'ignored-link.md'));
        await mkdir(join(storeFolder, 'auth-tokens'), { recursive: true });
        await writeFile(join(storeFolder, 'auth-tokens', 'root.token'), 'must-never-be-packed');
        await mkdir(join(storeFolder, 'logs'), { recursive: true });
        await writeFile(join(storeFolder, 'logs', 'app.log'), 'must-never-be-packed');

        const hashBefore = await sha256File(liveDbPath);
        const result = await createOfflineMemoryBackupArchive({
            storeFolder,
            configPath,
            destinationPath: archivePath,
        });
        const hashAfter = await sha256File(liveDbPath);

        expect(hashAfter)
            .toBe(hashBefore);
        expect(result.schemaVersion)
            .toBe(112);
        expect(result.sizeBytes)
            .toBeGreaterThan(0);

        const validated = await validateBackupArchive(archivePath);

        expect(validated.entryNames)
            .toContain('db/memory.sqlite');
        expect(validated.entryNames)
            .toContain(`wiki/notes/${longFileName}`);
        expect(validated.entryNames)
            .not.toContain('wiki/notes/ignored-link.md');
        expect(validated.entryNames.some(name => name.startsWith('auth-tokens/') || name.startsWith('logs/')))
            .toBe(false);
    });

    it('rejects a config.toml containing secrets and fails cleanly', async () => {
        const liveDbPath = join(storeFolder, 'db', 'memory.sqlite');
        const liveDb = new DatabaseSync(liveDbPath);

        liveDb.exec('CREATE TABLE t (id INTEGER PRIMARY KEY);');
        liveDb.close();
        await writeFile(configPath, 'embedding_provider = "none"\napi_key = "sk-testsecret1234567890"\n');

        await expect(createOfflineMemoryBackupArchive({
            storeFolder,
            configPath,
            destinationPath: archivePath,
        }))
            .rejects.toThrow('contains a secret');
    });

    it('fails cleanly when the SQLite database file is corrupt', async () => {
        await writeFile(join(storeFolder, 'db', 'memory.sqlite'), 'not a sqlite database');

        await expect(createOfflineMemoryBackupArchive({
            storeFolder,
            configPath,
            destinationPath: archivePath,
        }))
            .rejects.toThrow();
    });

    it('fails cleanly instead of silently skipping an unreadable WAL sidecar file', async () => {
        const liveDbPath = join(storeFolder, 'db', 'memory.sqlite');
        const walPath = `${liveDbPath}-wal`;
        const liveDb = new DatabaseSync(liveDbPath);

        liveDb.exec('CREATE TABLE t (id INTEGER PRIMARY KEY);');
        liveDb.close();
        await writeFile(walPath, 'unreadable-wal');
        await chmod(walPath, 0o000);

        try {
            await expect(createOfflineMemoryBackupArchive({
                storeFolder,
                configPath,
                destinationPath: archivePath,
            }))
                .rejects.toThrow();
        } finally {
            await chmod(walPath, 0o600);
        }
    });

    it('encodes exact POSIX PAX path record byte lengths across digit boundaries', () => {
        const shortRecord = encodePaxPathRecord('a');
        const boundaryRecord = encodePaxPathRecord('a'.repeat(91));

        expect(shortRecord.toString('utf8'))
            .toBe('9 path=a\n');
        expect(boundaryRecord.length)
            .toBe(Number.parseInt(boundaryRecord.toString('utf8')
                .split(' ')[0] ?? '0', 10));
    });
});
