import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';

// Validates ai-memory backup archives before upload or restore.
// Checks gzip integrity, tar block structure, forbidden paths, path traversal, and secret patterns in config.toml.

interface ValidatedBackupArchive {
    sizeBytes: number;
    md5Checksum: string;
    entryNames: string[];
}

interface TarEntry {
    name: string;
    typeFlag: string;
    size: number;
    linkName: string;
    content: Buffer;
}

const gunzipAsync = promisify(gunzip);
const TAR_BLOCK_SIZE = 512;
const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024;
const ALLOWED_TAR_TOP_LEVEL_PREFIXES = ['db/', 'wiki/'];
const ALLOWED_TAR_ROOT_FILES = new Set(['config.toml', 'manifest.json', 'version', 'VERSION', 'db', 'wiki']);
const FORBIDDEN_TOP_LEVEL_SEGMENTS = new Set(['auth-tokens', 'raw', 'models', 'logs', 'vault']);
const FORBIDDEN_ANYWHERE_SEGMENTS = new Set(['auth-tokens', '.env']);
// Secret patterns that must never appear in a backed-up config.toml (including dotted or quoted TOML keys).
const SECRET_CONFIG_KEY_PATTERN = /^\s*(?:[A-Za-z0-9_.-]+\.)?["']?(?:api_key|api_secret|token|auth_token|bearer_token|root_token|hook_token|token_pepper|password|client_secret|private_key|secret_key|llm_api_key|embedding_api_key|rerank_api_key)["']?\s*=/i;
const SECRET_VALUE_PATTERN = /(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{20,}|ya29\.[A-Za-z0-9._-]{20,}|Bearer\s+[A-Za-z0-9._-]{16,}|-----BEGIN\s+[A-Z ]*PRIVATE KEY-----)/;

function isAllZeroBlock(block: Buffer): boolean {
    return block.every(byte => byte === 0);
}

function readNullTerminatedAscii(buffer: Buffer, start: number, length: number): string {
    const slice = buffer.subarray(start, start + length);
    const nullIndex = slice.indexOf(0);
    const trimmed = nullIndex === -1 ? slice : slice.subarray(0, nullIndex);

    return trimmed.toString('utf8');
}

function parseTarOctal(buffer: Buffer, start: number, length: number): number {
    const raw = readNullTerminatedAscii(buffer, start, length)
        .trim();

    if (raw === '') {
        return 0;
    }

    if (!/^[0-7]+$/.test(raw)) {
        throw new Error('The backup archive has a corrupt tar header.');
    }

    return Number.parseInt(raw, 8);
}

function verifyTarChecksum(header: Buffer): void {
    const storedChecksum = parseTarOctal(header, 148, 8);
    let unsignedSum = 0;

    // Tar header checksum sums all 512 header bytes with the 8-byte checksum field treated as ASCII spaces.
    // eslint-disable-next-line no-restricted-syntax -- fixed 512-byte binary header checksum
    for (let index = 0; index < TAR_BLOCK_SIZE; index += 1) {
        const byte = index >= 148 && index < 156 ? 0x20 : (header[index] ?? 0);

        unsignedSum += byte;
    }

    if (unsignedSum !== storedChecksum) {
        throw new Error('The backup archive failed the tar header checksum.');
    }
}

function parseTarEntries(tarBuffer: Buffer): TarEntry[] {
    if (tarBuffer.length < TAR_BLOCK_SIZE || tarBuffer.length % TAR_BLOCK_SIZE !== 0) {
        throw new Error('The backup archive is not a valid tar file.');
    }

    const entries: TarEntry[] = [];
    let offset = 0;
    let pendingLongName: string | undefined;
    let pendingLongLink: string | undefined;
    let pendingPaxPath: string | undefined;

    // Sequential variable-length tar blocks cannot be parsed cleanly with array methods.
    // eslint-disable-next-line no-restricted-syntax -- sequential tar block decoding
    while (offset + TAR_BLOCK_SIZE <= tarBuffer.length) {
        const header = tarBuffer.subarray(offset, offset + TAR_BLOCK_SIZE);

        if (isAllZeroBlock(header)) {
            break;
        }

        verifyTarChecksum(header);

        const baseName = readNullTerminatedAscii(header, 0, 100);
        const prefix = readNullTerminatedAscii(header, 345, 155);
        const size = parseTarOctal(header, 124, 12);
        const typeFlag = readNullTerminatedAscii(header, 156, 1) || '0';
        const rawLinkName = readNullTerminatedAscii(header, 157, 100);
        const dataStart = offset + TAR_BLOCK_SIZE;
        const dataEnd = dataStart + size;

        if (dataEnd > tarBuffer.length) {
            throw new Error('The backup archive is truncated.');
        }

        const content = tarBuffer.subarray(dataStart, dataEnd);
        const paddedSize = Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;

        offset = dataStart + paddedSize;

        if (typeFlag === 'L') {
            pendingLongName = content.toString('utf8')
                .replace(/\0+$/, '');
            continue;
        }

        if (typeFlag === 'K') {
            pendingLongLink = content.toString('utf8')
                .replace(/\0+$/, '');
            continue;
        }

        if (typeFlag === 'x') {
            pendingPaxPath = readPaxHeaderPath(content);
            continue;
        }

        if (typeFlag === 'g') {
            throw new Error('The backup archive contains a disallowed global PAX header.');
        }

        const combinedName = prefix === '' ? baseName : `${prefix}/${baseName}`;
        const name = pendingPaxPath ?? pendingLongName ?? combinedName;
        const linkName = pendingLongLink ?? rawLinkName;

        pendingLongName = undefined;
        pendingLongLink = undefined;
        pendingPaxPath = undefined;
        entries.push({ name, typeFlag, size, linkName, content });
    }

    return entries;
}

// Parses POSIX PAX extended header records strictly by `<byte-length> <key>=<value>\n` framing.
// Rejects malformed records as well as `size` or `linkpath` overrides that could desynchronize tar parsing.
function readPaxHeaderPath(paxBuffer: Buffer): string | undefined {
    let offset = 0;
    let resolvedPath: string | undefined;

    // Sequential variable-length byte-counted PAX records cannot be parsed cleanly with array methods.
    // eslint-disable-next-line no-restricted-syntax -- sequential PAX byte-length record decoding
    while (offset < paxBuffer.length) {
        const spaceIndex = paxBuffer.indexOf(0x20, offset);

        if (spaceIndex === -1 || spaceIndex === offset) {
            throw new Error('The backup archive has a corrupt PAX header.');
        }

        const lengthSlice = paxBuffer.subarray(offset, spaceIndex);
        const lengthText = lengthSlice.toString('ascii');

        if (!/^\d+$/.test(lengthText)) {
            throw new Error('The backup archive has a corrupt PAX header length.');
        }

        const recordLength = Number.parseInt(lengthText, 10);
        const recordEnd = offset + recordLength;

        if (recordLength <= (spaceIndex - offset) + 2 || recordEnd > paxBuffer.length) {
            throw new Error('The backup archive has a truncated PAX header.');
        }

        if (paxBuffer[recordEnd - 1] !== 0x0a) {
            throw new Error('The backup archive has an unterminated PAX record.');
        }

        const payloadSlice = paxBuffer.subarray(spaceIndex + 1, recordEnd - 1);
        const equalsIndex = payloadSlice.indexOf(0x3d);

        if (equalsIndex <= 0) {
            throw new Error('The backup archive has an invalid PAX key.');
        }

        const keySlice = payloadSlice.subarray(0, equalsIndex);
        const valueSlice = payloadSlice.subarray(equalsIndex + 1);
        const key = keySlice.toString('utf8');
        const value = valueSlice.toString('utf8');

        if (key === 'size' || key === 'linkpath') {
            throw new Error(`The backup archive contains a disallowed PAX attribute: ${key}`);
        }

        if (key === 'path') {
            resolvedPath = value;
        }

        offset = recordEnd;
    }

    return resolvedPath;
}

function normalizeArchivePath(rawPath: string): string {
    const withoutLeadingDot = rawPath.startsWith('./') ? rawPath.slice(2) : rawPath;

    return withoutLeadingDot;
}

function checkArchiveEntry(entry: TarEntry): string {
    const rawName = entry.name;

    if (rawName === '' || rawName === '.' || rawName === './') {
        return '.';
    }

    if (rawName.startsWith('/') || rawName.includes('\\') || rawName.includes('\0')) {
        throw new Error(`The backup archive contains an unsafe path: ${rawName}`);
    }

    const normalized = normalizeArchivePath(rawName);
    const segments = normalized.split('/')
        .filter(segment => segment !== '');

    if (segments.some(segment => segment === '..')) {
        throw new Error(`The backup archive contains a path traversal entry: ${rawName}`);
    }

    if (entry.typeFlag !== '0' && entry.typeFlag !== '5') {
        throw new Error(`The backup archive contains a disallowed entry type: ${rawName}`);
    }

    const topSegment = segments[0];

    if (topSegment !== undefined && FORBIDDEN_TOP_LEVEL_SEGMENTS.has(topSegment)) {
        throw new Error(`The backup archive contains a forbidden entry: ${topSegment}`);
    }

    const forbiddenSegment = segments.find(segment => FORBIDDEN_ANYWHERE_SEGMENTS.has(segment));

    if (forbiddenSegment !== undefined) {
        throw new Error(`The backup archive contains a forbidden entry: ${forbiddenSegment}`);
    }

    const isAllowed = ALLOWED_TAR_ROOT_FILES.has(normalized)
        || ALLOWED_TAR_TOP_LEVEL_PREFIXES.some(prefix => normalized.startsWith(prefix));

    if (!isAllowed) {
        throw new Error(`The backup archive contains an unexpected entry: ${normalized}`);
    }

    if (normalized === 'config.toml') {
        const configText = entry.content.toString('utf8');

        checkConfigTomlHasNoSecrets(configText);
    }

    return normalized;
}

function checkConfigTomlHasNoSecrets(configText: string): void {
    const lines = configText.split(/\r?\n/);
    const hasSecretLine = lines.some((line) => {
        const trimmed = line.trim();

        if (trimmed === '' || trimmed.startsWith('#')) {
            return false;
        }

        return SECRET_CONFIG_KEY_PATTERN.test(trimmed) || SECRET_VALUE_PATTERN.test(trimmed);
    });

    if (hasSecretLine) {
        throw new Error('The backup config.toml contains a secret or credential and cannot be used.');
    }
}

function computeBufferMd5(data: Buffer): string {
    return createHash('md5')
        .update(data)
        .digest('hex');
}

async function validateBackupArchive(archivePath: string): Promise<ValidatedBackupArchive> {
    const fileStats = await stat(archivePath);

    if (!fileStats.isFile() || fileStats.size <= 0) {
        throw new Error('The backup archive is missing or empty.');
    }

    if (fileStats.size > MAX_ARCHIVE_BYTES) {
        throw new Error('The backup archive exceeds the maximum supported size.');
    }

    const compressedBytes = await readFile(archivePath);
    let uncompressed: Buffer;

    try {
        uncompressed = await gunzipAsync(compressedBytes, { maxOutputLength: MAX_UNCOMPRESSED_BYTES });
    } catch {
        throw new Error('The backup archive is not a valid gzip file.');
    }

    const entries = parseTarEntries(uncompressed);

    if (entries.length === 0) {
        throw new Error('The backup archive contains no files.');
    }

    const entryNames = entries.map(checkArchiveEntry)
        .filter(name => name !== '.');
    const hasMemoryData = entryNames.some(name => name.startsWith('db/') || name.startsWith('wiki/'));

    if (!hasMemoryData) {
        throw new Error('The backup archive does not contain ai-memory database or wiki files.');
    }

    const md5Checksum = computeBufferMd5(compressedBytes);

    return { sizeBytes: fileStats.size, md5Checksum, entryNames };
}

export {
    MAX_ARCHIVE_BYTES,
    checkConfigTomlHasNoSecrets,
    computeBufferMd5,
    parseTarEntries,
    validateBackupArchive,
};
export type { TarEntry, ValidatedBackupArchive };
