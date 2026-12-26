import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { renderAiMemoryConfig } from './AiMemoryService.ts';
import { checkConfigTomlHasNoSecrets, validateBackupArchive } from './memoryBackupArchive.ts';

const gzipAsync = promisify(gzip);

interface ArchiveSpecEntry {
    name: string;
    content?: string;
    typeFlag?: string;
}

function buildTarHeader(name: string, size: number, typeFlag: string): Buffer {
    const header = Buffer.alloc(512, 0);

    header.write(name, 0, Math.min(name.length, 100), 'utf8');
    header.write('0000644\0', 100, 'ascii');
    header.write('0000000\0', 108, 'ascii');
    header.write('0000000\0', 116, 'ascii');
    header.write(`${size.toString(8)
        .padStart(11, '0')}\0`, 124, 'ascii');
    header.write('00000000000\0', 136, 'ascii');
    header.write('        ', 148, 'ascii');
    header.write(typeFlag, 156, 'ascii');
    header.write('ustar\0', 257, 'ascii');
    header.write('00', 263, 'ascii');

    let checksum = 0;

    // eslint-disable-next-line no-restricted-syntax -- fixed 512-byte tar header checksum in test helper
    for (let index = 0; index < 512; index += 1) {
        checksum += header[index] ?? 0;
    }

    header.write(`${checksum.toString(8)
        .padStart(6, '0')}\0 `, 148, 'ascii');

    return header;
}

async function writeTestTarGz(archivePath: string, entries: ArchiveSpecEntry[]): Promise<void> {
    const chunks: Buffer[] = [];

    entries.forEach((entry) => {
        const body = Buffer.from(entry.content ?? '', 'utf8');
        const header = buildTarHeader(entry.name, body.length, entry.typeFlag ?? '0');

        chunks.push(header);

        if (body.length > 0) {
            chunks.push(body);
            const remainder = body.length % 512;

            if (remainder !== 0) {
                chunks.push(Buffer.alloc(512 - remainder, 0));
            }
        }
    });

    chunks.push(Buffer.alloc(1024, 0));

    const tarBuffer = Buffer.concat(chunks);
    const compressed = await gzipAsync(tarBuffer);

    await writeFile(archivePath, compressed);
}

describe('validateBackupArchive', () => {
    let tempDir: string;

    beforeEach(async () => {
        tempDir = await mkdtemp(join(tmpdir(), 'cloudbot-archive-test-'));
    });

    afterEach(async () => {
        await rm(tempDir, { recursive: true, force: true });
    });

    it('accepts a valid ai-memory archive including wiki/.git/logs and clean config.toml', async () => {
        const archivePath = join(tempDir, 'valid.tar.gz');

        await writeTestTarGz(archivePath, [
            { name: 'wiki/', typeFlag: '5' },
            { name: 'wiki/.git/logs/HEAD', content: '0000000000000000000000000000000000000000 commit\n' },
            { name: 'wiki/notes/demo.md', content: '# Demo\n' },
            { name: 'db/memory.sqlite', content: 'SQLite format 3\0' },
            { name: 'config.toml', content: 'embedding_provider = "none"\n' },
        ]);

        const validated = await validateBackupArchive(archivePath);

        expect(validated.sizeBytes)
            .toBeGreaterThan(0);
        expect(validated.md5Checksum)
            .toMatch(/^[a-f0-9]{32}$/);
        expect(validated.entryNames)
            .toContain('db/memory.sqlite');
    });

    it('rejects empty or non-gzip files', async () => {
        const emptyPath = join(tempDir, 'empty.tar.gz');
        const badPath = join(tempDir, 'bad.tar.gz');

        await writeFile(emptyPath, '');
        await writeFile(badPath, 'not a gzip archive');

        await expect(validateBackupArchive(emptyPath))
            .rejects.toThrow('missing or empty');
        await expect(validateBackupArchive(badPath))
            .rejects.toThrow('valid gzip');
    });

    it('rejects forbidden top-level folders such as auth-tokens, raw, models and logs', async () => {
        const authPath = join(tempDir, 'with-auth.tar.gz');
        const logsPath = join(tempDir, 'with-logs.tar.gz');

        await writeTestTarGz(authPath, [
            { name: 'db/memory.sqlite', content: 'db' },
            { name: 'auth-tokens/root.token', content: 'secret' },
        ]);
        await writeTestTarGz(logsPath, [
            { name: 'db/memory.sqlite', content: 'db' },
            { name: 'logs/server.log', content: 'line' },
        ]);

        await expect(validateBackupArchive(authPath))
            .rejects.toThrow('forbidden entry: auth-tokens');
        await expect(validateBackupArchive(logsPath))
            .rejects.toThrow('forbidden entry: logs');
    });

    it('rejects path traversal and symlink entries', async () => {
        const traversalPath = join(tempDir, 'traversal.tar.gz');
        const symlinkPath = join(tempDir, 'symlink.tar.gz');

        await writeTestTarGz(traversalPath, [
            { name: 'db/memory.sqlite', content: 'db' },
            { name: 'wiki/../../etc/passwd', content: 'x' },
        ]);
        await writeTestTarGz(symlinkPath, [
            { name: 'db/memory.sqlite', content: 'db' },
            { name: 'wiki/link', typeFlag: '2' },
        ]);

        await expect(validateBackupArchive(traversalPath))
            .rejects.toThrow('path traversal');
        await expect(validateBackupArchive(symlinkPath))
            .rejects.toThrow('disallowed entry type');
    });

    it('rejects PAX header spoofing, global PAX headers, PAX size overrides and special tar entry types', async () => {
        const spoofedPaxPath = join(tempDir, 'spoofed-pax.tar.gz');
        const globalPaxPath = join(tempDir, 'global-pax.tar.gz');
        const sizePaxPath = join(tempDir, 'size-pax.tar.gz');
        const fifoPath = join(tempDir, 'fifo.tar.gz');
        const makePaxRecord = (key: string, value: string): string => {
            const body = ` ${key}=${value}\n`;
            const length = Buffer.byteLength(body) + String(Buffer.byteLength(body) + 2).length;
            const candidate = `${String(length)}${body}`;

            return Buffer.byteLength(candidate) === length
                ? candidate
                : `${String(Buffer.byteLength(body) + String(length + 1).length)}${body}`;
        };

        await writeTestTarGz(spoofedPaxPath, [
            { name: 'db/memory.sqlite', content: 'db' },
            {
                name: 'pax-header',
                typeFlag: 'x',
                content: `${makePaxRecord('comment', 'ok path=wiki/ok.md')}${makePaxRecord('path', '../../etc/evil.txt')}`,
            },
            { name: 'wiki/ok.md', content: 'x' },
        ]);
        await writeTestTarGz(globalPaxPath, [
            { name: 'pax-global', typeFlag: 'g', content: makePaxRecord('path', 'wiki/ok.md') },
            { name: 'db/memory.sqlite', content: 'db' },
        ]);
        await writeTestTarGz(sizePaxPath, [
            { name: 'pax-size', typeFlag: 'x', content: makePaxRecord('size', '9999') },
            { name: 'db/memory.sqlite', content: 'db' },
        ]);
        await writeTestTarGz(fifoPath, [
            { name: 'db/memory.sqlite', content: 'db' },
            { name: 'wiki/pipe', typeFlag: '6' },
        ]);

        await expect(validateBackupArchive(spoofedPaxPath))
            .rejects.toThrow('path traversal');
        await expect(validateBackupArchive(globalPaxPath))
            .rejects.toThrow('global PAX header');
        await expect(validateBackupArchive(sizePaxPath))
            .rejects.toThrow('disallowed PAX attribute: size');
        await expect(validateBackupArchive(fifoPath))
            .rejects.toThrow('disallowed entry type');
    });

    it('rejects a config.toml that contains secret keys, dotted or quoted keys, or token values', async () => {
        const secretPath = join(tempDir, 'secret-config.tar.gz');

        await writeTestTarGz(secretPath, [
            { name: 'db/memory.sqlite', content: 'db' },
            { name: 'config.toml', content: 'embedding_provider = "none"\napi_key = "fake-value"\n' },
        ]);

        await expect(validateBackupArchive(secretPath))
            .rejects.toThrow('contains a secret');
        expect(() => {
            checkConfigTomlHasNoSecrets('embedding_provider = "none"\n');
        })
            .not.toThrow();
        expect(() => {
            checkConfigTomlHasNoSecrets(renderAiMemoryConfig());
        })
            .not.toThrow();
        expect(() => {
            checkConfigTomlHasNoSecrets('llm.api_key = "fake"\n');
        })
            .toThrow('contains a secret');
        expect(() => {
            checkConfigTomlHasNoSecrets('"api_key" = "fake"\n');
        })
            .toThrow('contains a secret');
        expect(() => {
            checkConfigTomlHasNoSecrets('note = "sk-testtoken1234567890abcdef"\n');
        })
            .toThrow('contains a secret');
    });
});
