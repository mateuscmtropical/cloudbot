import type { MemoryProfileEntry, MemoryProfileOverview } from '../../shared/memorySettingsTypes.ts';
import type { AiMemoryService } from './AiMemoryService.ts';
import { resolveMemoryBaseUrl } from './MemoryBriefing.ts';
import type { MemoryFetchFunction } from './MemoryBriefing.ts';
import { containsSecretOrSensitiveData } from './memorySecretFilter.ts';

// Server-side loopback HTTP client for inspecting and managing the owner's cross-project profile
// and profile/_do_not_record.md blocklist. Personal profile learning is disabled in shared groups.

const PROFILE_REQUEST_TIMEOUT_MS = 3_000;
const DO_NOT_RECORD_PATH = 'profile/_do_not_record.md';
const DEFAULT_PROFILE_SCOPE = { workspace: 'default', project: '_global' } as const;
const MAX_DO_NOT_RECORD_RULES = 256;
const MAX_DO_NOT_RECORD_RULE_BYTES = 200;
const PROFILE_ENTRY_PATH_PATTERN = /^profile\/[a-z0-9._/-]+\.md$/i;
const GROUP_PROFILE_REASON = 'Personal profile learning is off in shared groups.';
const SERVICE_OFFLINE_REASON = 'Long-term memory is starting up.';
const PROFILE_UNREACHABLE_REASON = 'Could not read the owner profile from the local memory server.';

function stripControlCharacters(raw: string): string {
    return Array.from(raw)
        .map((char) => {
            const code = char.charCodeAt(0);

            return code < 32 || code === 127 ? ' ' : char;
        })
        .join('');
}

interface ProfileScope {
    workspace: string;
    project: string;
}

type ProfileMemoryService = Pick<AiMemoryService, 'serverBaseUrl' | 'isReady'>;

interface AiMemoryProfileClientOptions {
    aiMemory: ProfileMemoryService;
    isGroup: boolean;
    fetchFunction?: MemoryFetchFunction | undefined;
    timeoutMs?: number | undefined;
}

class MemoryProfileForbiddenError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'MemoryProfileForbiddenError';
    }
}

class MemoryProfileValidationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'MemoryProfileValidationError';
    }
}

class MemoryProfileUnavailableError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'MemoryProfileUnavailableError';
    }
}

function readRecord(value: unknown): Record<string, unknown> {
    return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

function readString(record: Record<string, unknown>, key: string): string | undefined {
    const value = record[key];

    return typeof value === 'string' ? value : undefined;
}

function readNumber(record: Record<string, unknown>, key: string): number {
    const value = record[key];

    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function readScope(record: Record<string, unknown>): ProfileScope {
    const scopeRecord = readRecord(record.scope);
    const rawWorkspace = readString(scopeRecord, 'workspace');
    const rawProject = readString(scopeRecord, 'project');
    const workspace = rawWorkspace?.trim() ?? '';
    const project = rawProject?.trim() ?? '';

    if (workspace !== '' && project !== '') {
        return { workspace, project };
    }

    return { ...DEFAULT_PROFILE_SCOPE };
}

function stripOuterQuotes(value: string): string {
    if (value.length < 2) {
        return value;
    }

    const first = value[0];
    const last = value[value.length - 1];

    if ((first === '"' && last === '"') || (first === '\'' && last === '\'') || (first === '`' && last === '`')) {
        return value.slice(1, -1)
            .trim();
    }

    return value;
}

// Mirrors upstream parse_do_not_record_page so rules shown in CloudBot match what ai-memory enforces.
function parseDoNotRecordMarkdown(body: string): string[] {
    const lines = body.split(/\r?\n/);
    const seen = new Set<string>();
    const rules: string[] = [];
    let inFence = false;

    lines.forEach((rawLine) => {
        const trimmed = rawLine.trim();

        if (trimmed.startsWith('```')) {
            inFence = !inFence;

            return;
        }

        if (inFence || trimmed === '' || trimmed === '---' || trimmed.startsWith('<!--') || /^#{1,6}\s/.test(trimmed)) {
            return;
        }

        const withoutMarker = trimmed.replace(/^(?:[-*+]\s+|\d+\.\s+)/, '')
            .trim();
        const cleaned = stripOuterQuotes(withoutMarker);

        if (cleaned === '' || seen.has(cleaned)) {
            return;
        }

        seen.add(cleaned);
        rules.push(cleaned);
    });

    return rules.slice(0, MAX_DO_NOT_RECORD_RULES);
}

function normalizeDoNotRecordRules(rawRules: readonly string[]): string[] {
    if (rawRules.length > MAX_DO_NOT_RECORD_RULES) {
        throw new MemoryProfileValidationError(`You can save at most ${String(MAX_DO_NOT_RECORD_RULES)} blocklist rules.`);
    }

    const seen = new Set<string>();
    const normalized: string[] = [];

    rawRules.forEach((rawRule) => {
        const cleaned = stripControlCharacters(rawRule)
            .replace(/\s+/g, ' ')
            .trim();

        if (cleaned === '') {
            return;
        }

        const byteLength = Buffer.byteLength(cleaned, 'utf8');

        if (byteLength > MAX_DO_NOT_RECORD_RULE_BYTES) {
            throw new MemoryProfileValidationError(`Each blocklist rule must be at most ${String(MAX_DO_NOT_RECORD_RULE_BYTES)} bytes.`);
        }

        if (containsSecretOrSensitiveData(cleaned)) {
            throw new MemoryProfileValidationError('Use a description of what to exclude without including a secret or sensitive number.');
        }

        if (!seen.has(cleaned)) {
            seen.add(cleaned);
            normalized.push(cleaned);
        }
    });

    return normalized;
}

function formatDoNotRecordMarkdown(rules: readonly string[]): string {
    const normalized = normalizeDoNotRecordRules(rules);

    if (normalized.length === 0) {
        return '# Do not record\n';
    }

    const bullets = normalized.map(rule => `- ${rule}`);

    return ['# Do not record', '', ...bullets, ''].join('\n');
}

function validateDeletableProfileEntryPath(rawPath: string): string {
    const normalized = rawPath.trim()
        .replace(/\\/g, '/')
        .replace(/\/+/g, '/');
    const segments = normalized.split('/');
    const lowerSegments = segments.map(segment => segment.toLowerCase());
    const hasBadSegment = segments.some(segment => segment === '' || segment === '.' || segment === '..');

    if (
        normalized === ''
        || normalized.includes('\0')
        || hasBadSegment
        || lowerSegments[0] !== 'profile'
        || lowerSegments.includes('_do_not_record.md')
        || normalized.toLowerCase() === DO_NOT_RECORD_PATH.toLowerCase()
        || !PROFILE_ENTRY_PATH_PATTERN.test(normalized)
    ) {
        throw new MemoryProfileValidationError('Select a valid learned profile entry to remove.');
    }

    return normalized;
}

function readAppliesTo(entry: Record<string, unknown>): string | undefined {
    const rawValue = entry.applies_to;

    if (typeof rawValue === 'string') {
        const trimmed = rawValue.trim();

        return trimmed === '' ? undefined : trimmed;
    }

    if (Array.isArray(rawValue)) {
        const tags = rawValue
            .filter((item): item is string => typeof item === 'string')
            .map(item => item.trim())
            .filter(item => item !== '');

        return tags.length === 0 ? undefined : tags.join(', ');
    }

    return undefined;
}

function isProfileEnabledFlag(value: unknown): boolean {
    if (value === false) {
        return false;
    }

    if (typeof value === 'string') {
        const normalized = value.trim()
            .toLowerCase();

        return normalized !== 'false' && normalized !== 'off';
    }

    return true;
}

function parseProfileEntries(rawList: unknown): MemoryProfileEntry[] {
    const record = readRecord(rawList);
    const items = Array.isArray(record.entries) ? record.entries : [];

    return items.flatMap((item): MemoryProfileEntry[] => {
        const entry = readRecord(item);
        const rawPath = readString(entry, 'path');
        const rawCategory = readString(entry, 'category');
        const rawStatement = readString(entry, 'statement');
        const path = rawPath?.trim() ?? '';
        const category = rawCategory?.trim() ?? 'general';
        const statement = rawStatement?.trim() ?? '';

        if (path === '' || statement === '') {
            return [];
        }

        const appliesTo = readAppliesTo(entry);
        const rawEnforcedBy = readString(entry, 'enforced_by');
        const enforcedBy = rawEnforcedBy?.trim();

        return [{
            path,
            category,
            statement,
            ...(appliesTo === undefined ? {} : { appliesTo }),
            ...(enforcedBy === undefined || enforcedBy === '' ? {} : { enforcedBy }),
        }];
    });
}

class AiMemoryProfileClient {
    private readonly aiMemory: ProfileMemoryService;
    private readonly isGroup: boolean;
    private readonly fetchFunction: MemoryFetchFunction;
    private readonly timeoutMs: number;

    constructor(options: AiMemoryProfileClientOptions) {
        this.aiMemory = options.aiMemory;
        this.isGroup = options.isGroup;
        this.fetchFunction = options.fetchFunction ?? fetch;
        this.timeoutMs = options.timeoutMs ?? PROFILE_REQUEST_TIMEOUT_MS;
    }

    async readOverview(): Promise<MemoryProfileOverview> {
        if (this.isGroup) {
            return {
                enabled: false,
                isGroup: true,
                entriesCount: 0,
                digestBytes: 0,
                entries: [],
                doNotRecord: [],
                unavailableReason: GROUP_PROFILE_REASON,
            };
        }

        const baseUrl = this.resolveReadyBaseUrl();

        if (baseUrl === undefined) {
            return {
                enabled: true,
                isGroup: false,
                entriesCount: 0,
                digestBytes: 0,
                entries: [],
                doNotRecord: [],
                unavailableReason: SERVICE_OFFLINE_REASON,
            };
        }

        const [statusJson, listJson] = await Promise.all([
            this.fetchJson(`${baseUrl}/admin/profile/status`),
            this.fetchJson(`${baseUrl}/admin/profile/list`),
        ]);

        if (statusJson === undefined || listJson === undefined) {
            return {
                enabled: true,
                isGroup: false,
                entriesCount: 0,
                digestBytes: 0,
                entries: [],
                doNotRecord: [],
                unavailableReason: PROFILE_UNREACHABLE_REASON,
            };
        }

        const statusRecord = readRecord(statusJson);
        const scope = readScope(statusRecord);
        const entries = parseProfileEntries(listJson);
        const doNotRecord = await this.readDoNotRecord(baseUrl, scope, statusRecord);
        const enabled = isProfileEnabledFlag(statusRecord.enabled);
        const reportedEntriesCount = readNumber(statusRecord, 'entries');
        const entriesCount = Math.max(reportedEntriesCount, entries.length);
        const digestBytes = readNumber(statusRecord, 'digest_bytes');

        return {
            enabled,
            isGroup: false,
            entriesCount,
            digestBytes,
            entries,
            doNotRecord,
        };
    }

    async saveDoNotRecord(rawRules: readonly string[]): Promise<MemoryProfileOverview> {
        this.ensurePersonalInstance();

        const baseUrl = this.resolveReadyBaseUrl();

        if (baseUrl === undefined) {
            throw new MemoryProfileUnavailableError('Long-term memory is not ready yet. Try again in a moment.');
        }

        const markdown = formatDoNotRecordMarkdown(rawRules);
        const scope = await this.discoverScope(baseUrl);
        const response = await this.postJson(`${baseUrl}/admin/write-page`, {
            workspace: scope.workspace,
            project: scope.project,
            path: DO_NOT_RECORD_PATH,
            body: markdown,
            tier: 'semantic',
        });

        void response.body?.cancel()
            .catch(() => undefined);

        if (!response.ok) {
            throw new MemoryProfileUnavailableError('Could not save the profile blocklist.');
        }

        return this.readOverview();
    }

    async deleteEntry(rawPath: string): Promise<MemoryProfileOverview> {
        this.ensurePersonalInstance();

        const validPath = validateDeletableProfileEntryPath(rawPath);
        const baseUrl = this.resolveReadyBaseUrl();

        if (baseUrl === undefined) {
            throw new MemoryProfileUnavailableError('Long-term memory is not ready yet. Try again in a moment.');
        }

        const scope = await this.discoverScope(baseUrl);
        const response = await this.postJson(`${baseUrl}/admin/delete-page`, {
            workspace: scope.workspace,
            project: scope.project,
            path: validPath,
        });

        void response.body?.cancel()
            .catch(() => undefined);

        if (!response.ok && response.status !== 404) {
            throw new MemoryProfileUnavailableError('Could not remove that profile item.');
        }

        return this.readOverview();
    }

    private ensurePersonalInstance(): void {
        if (this.isGroup) {
            throw new MemoryProfileForbiddenError(GROUP_PROFILE_REASON);
        }
    }

    private resolveReadyBaseUrl(): string | undefined {
        if (!this.aiMemory.isReady()) {
            return undefined;
        }

        const serverBaseUrl = this.aiMemory.serverBaseUrl();

        return resolveMemoryBaseUrl(serverBaseUrl);
    }

    private async discoverScope(baseUrl: string): Promise<ProfileScope> {
        const statusJson = await this.fetchJson(`${baseUrl}/admin/profile/status`);
        const statusRecord = readRecord(statusJson);

        return readScope(statusRecord);
    }

    private async readDoNotRecord(
        baseUrl: string,
        scope: ProfileScope,
        statusRecord: Record<string, unknown>,
    ): Promise<string[]> {
        const params = new URLSearchParams({
            workspace: scope.workspace,
            project: scope.project,
            path: DO_NOT_RECORD_PATH,
        });
        const pageJson = await this.fetchJson(`${baseUrl}/admin/read-page?${params.toString()}`);
        const pageRecord = readRecord(pageJson);
        const body = readString(pageRecord, 'body');
        const pageRules = body === undefined ? [] : parseDoNotRecordMarkdown(body);
        const configRules = Array.isArray(statusRecord.do_not_record)
            ? statusRecord.do_not_record.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
            : [];
        const combined = [...pageRules, ...configRules];
        const unique = [...new Set(combined)];

        return unique.slice(0, MAX_DO_NOT_RECORD_RULES);
    }

    private async fetchJson(url: string): Promise<unknown> {
        try {
            const response = await this.fetchFunction(url, {
                method: 'GET',
                headers: { accept: 'application/json' },
                signal: AbortSignal.timeout(this.timeoutMs),
            });

            if (!response.ok) {
                void response.body?.cancel()
                    .catch(() => undefined);

                return undefined;
            }

            return await response.json();
        } catch {
            return undefined;
        }
    }

    private async postJson(url: string, body: Record<string, unknown>): Promise<Response> {
        try {
            return await this.fetchFunction(url, {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'accept': 'application/json' },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(this.timeoutMs),
            });
        } catch {
            throw new MemoryProfileUnavailableError('Could not reach the local memory server.');
        }
    }
}

export {
    AiMemoryProfileClient,
    DEFAULT_PROFILE_SCOPE,
    DO_NOT_RECORD_PATH,
    MAX_DO_NOT_RECORD_RULES,
    MAX_DO_NOT_RECORD_RULE_BYTES,
    MemoryProfileForbiddenError,
    MemoryProfileUnavailableError,
    MemoryProfileValidationError,
    formatDoNotRecordMarkdown,
    normalizeDoNotRecordRules,
    parseDoNotRecordMarkdown,
    validateDeletableProfileEntryPath,
};
export type { AiMemoryProfileClientOptions, ProfileMemoryService, ProfileScope };
