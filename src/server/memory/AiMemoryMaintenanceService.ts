import { createHash } from 'node:crypto';

import type {
    BotMemoryMaintenanceSummary,
    MemoryLintFinding,
    MemoryMaintenanceReport,
    MemorySweepDryRunSummary,
} from '../../shared/memorySettingsTypes.ts';
import type { AiMemoryService } from './AiMemoryService.ts';
import { AI_MEMORY_WORKSPACE, resolveMemoryBaseUrl } from './MemoryBriefing.ts';
import type { MemoryFetchFunction } from './MemoryBriefing.ts';
import type { MemoryKeyValueStore, NamedBot } from './MemorySettings.ts';

// Runs scheduled deterministic memory lint (no_llm: true) and dry-run forget sweep (dry_run: true)
// across all bots. Strictly report-only: never deletes durable pages and never uses paid LLM keys.
// Notifies the owner only when a scheduled run discovers new actionable items.

const DEFAULT_MAINTENANCE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SCHEDULE_POLL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_INITIAL_DELAY_MS = 2 * 60 * 1000;
const MAINTENANCE_REQUEST_TIMEOUT_MS = 10_000;
const LAST_REPORT_SETTING_KEY = 'memory.maintenance.lastReport';
const LAST_RUN_AT_SETTING_KEY = 'memory.maintenance.lastRunAt';
const LAST_FINGERPRINT_SETTING_KEY = 'memory.maintenance.lastNotifiedFingerprint';

type MaintenanceMemoryService = Pick<AiMemoryService, 'serverBaseUrl' | 'isReady'>;

interface AiMemoryMaintenanceServiceOptions {
    aiMemory: MaintenanceMemoryService;
    listBots: () => Promise<readonly NamedBot[]>;
    settings?: MemoryKeyValueStore | undefined;
    intervalMs?: number | undefined;
    initialDelayMs?: number | undefined;
    timeoutMs?: number | undefined;
    fetchFunction?: MemoryFetchFunction | undefined;
    now?: (() => Date) | undefined;
    onActionableReport?: ((report: MemoryMaintenanceReport, summaryText: string) => void | Promise<void>) | undefined;
    log?: ((message: string) => void) | undefined;
}

function readRecord(value: unknown): Record<string, unknown> {
    return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

function readString(record: Record<string, unknown>, key: string): string {
    const value = record[key];

    return typeof value === 'string' ? value.trim() : '';
}

function readNumber(record: Record<string, unknown>, key: string): number {
    const value = record[key];

    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function readStringArray(record: Record<string, unknown>, key: string): string[] {
    const value = record[key];

    if (!Array.isArray(value)) {
        return [];
    }

    return value.flatMap((entry): string[] => {
        if (typeof entry === 'string' && entry.trim() !== '') {
            return [entry.trim()];
        }

        if (typeof entry === 'object' && entry !== null) {
            const path = readString(entry as Record<string, unknown>, 'path');

            return path === '' ? [] : [path];
        }

        return [];
    });
}

function parseLintFindings(raw: unknown): MemoryLintFinding[] {
    const record = readRecord(raw);
    const findings = Array.isArray(record.findings) ? record.findings : [];

    return findings.flatMap((item): MemoryLintFinding[] => {
        const entry = readRecord(item);
        const kind = readString(entry, 'kind') || 'other';
        const severity = readString(entry, 'severity') || 'info';
        const message = readString(entry, 'message');
        const pages = readStringArray(entry, 'pages');

        if (message === '' && pages.length === 0) {
            return [];
        }

        return [{ kind, severity, message, pages }];
    });
}

function emptySweepSummary(): MemorySweepDryRunSummary {
    return {
        candidatesEvaluated: 0,
        evictedCount: 0,
        compactedCount: 0,
        mergedCount: 0,
        expiredCount: 0,
        observationsPrunable: 0,
        ledgersPrunable: 0,
        evictedPages: [],
        expiredPages: [],
    };
}

function parseSweepSummary(raw: unknown): MemorySweepDryRunSummary {
    if (raw === undefined || raw === null) {
        return emptySweepSummary();
    }

    const record = readRecord(raw);
    const evictedPages = readStringArray(record, 'evicted');
    const compactedPages = readStringArray(record, 'compacted');
    const mergedPages = readStringArray(record, 'merged');
    const expiredPages = readStringArray(record, 'expired');

    return {
        candidatesEvaluated: readNumber(record, 'candidates_evaluated'),
        evictedCount: evictedPages.length,
        compactedCount: compactedPages.length,
        mergedCount: mergedPages.length,
        expiredCount: expiredPages.length,
        observationsPrunable: readNumber(record, 'observations_prunable'),
        ledgersPrunable: readNumber(record, 'ledgers_prunable'),
        evictedPages,
        expiredPages,
    };
}

function countSweepCandidates(sweep: MemorySweepDryRunSummary): number {
    return sweep.evictedCount + sweep.compactedCount + sweep.mergedCount + sweep.expiredCount;
}

function computeReportFingerprint(report: MemoryMaintenanceReport): string {
    const normalizedBots = report.bots
        .filter(bot => bot.hasActionableItems)
        .map(bot => ({
            botId: bot.botId,
            findings: bot.lintFindings.map(finding => `${finding.kind}:${finding.severity}:${finding.pages.join(',')}:${finding.message}`)
                .sort(),
            evicted: [...bot.sweep.evictedPages].sort(),
            expired: [...bot.sweep.expiredPages].sort(),
            compacted: bot.sweep.compactedCount,
            merged: bot.sweep.mergedCount,
        }))
        .sort((first, second) => first.botId.localeCompare(second.botId));

    const serialized = JSON.stringify(normalizedBots);

    return createHash('sha256')
        .update(serialized)
        .digest('hex');
}

function formatMaintenanceNotice(report: MemoryMaintenanceReport): string {
    const parts: string[] = [];

    if (report.totalLintFindings > 0) {
        const label = report.totalLintFindings === 1 ? 'memory lint issue' : 'memory lint issues';

        parts.push(`${String(report.totalLintFindings)} ${label}`);
    }

    if (report.totalSweepCandidates > 0) {
        const label = report.totalSweepCandidates === 1 ? 'stale page candidate' : 'stale page candidates';

        parts.push(`${String(report.totalSweepCandidates)} ${label}`);
    }

    const affectedBots = report.bots
        .filter(bot => bot.hasActionableItems)
        .map(bot => bot.botName);
    const summary = parts.join(' and ');
    const botList = affectedBots.length === 0 ? '' : ` (${affectedBots.join(', ')})`;

    return `Memory health check found ${summary}${botList}. Nothing was deleted. Review it in Account, Memory settings.`;
}

function parseStoredReport(raw: string | undefined): MemoryMaintenanceReport | undefined {
    if (raw === undefined || raw.trim() === '') {
        return undefined;
    }

    try {
        const parsed = JSON.parse(raw) as Partial<MemoryMaintenanceReport>;

        if (typeof parsed.ranAt !== 'string' || !Array.isArray(parsed.bots)) {
            return undefined;
        }

        return parsed as MemoryMaintenanceReport;
    } catch {
        return undefined;
    }
}

class AiMemoryMaintenanceService {
    private readonly aiMemory: MaintenanceMemoryService;
    private readonly listBots: () => Promise<readonly NamedBot[]>;
    private readonly settings: MemoryKeyValueStore | undefined;
    private readonly intervalMs: number;
    private readonly initialDelayMs: number;
    private readonly timeoutMs: number;
    private readonly fetchFunction: MemoryFetchFunction;
    private readonly now: () => Date;
    private readonly onActionableReport: ((report: MemoryMaintenanceReport, summaryText: string) => void | Promise<void>) | undefined;
    private readonly log: (message: string) => void;
    private initialTimer: NodeJS.Timeout | undefined;
    private repeatTimer: NodeJS.Timeout | undefined;
    private runningCheck: Promise<MemoryMaintenanceReport> | undefined;

    constructor(options: AiMemoryMaintenanceServiceOptions) {
        this.aiMemory = options.aiMemory;
        this.listBots = options.listBots;
        this.settings = options.settings;
        this.intervalMs = options.intervalMs ?? DEFAULT_MAINTENANCE_INTERVAL_MS;
        this.initialDelayMs = options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
        this.timeoutMs = options.timeoutMs ?? MAINTENANCE_REQUEST_TIMEOUT_MS;
        this.fetchFunction = options.fetchFunction ?? fetch;
        this.now = options.now ?? (() => new Date());
        this.onActionableReport = options.onActionableReport;
        this.log = options.log ?? console.error;
    }

    startSchedule(): void {
        this.stopSchedule();

        const runIfDue = (): void => {
            void this.runScheduledIfDue()
                .catch((error: unknown) => {
                    this.log(`Scheduled memory health check failed: ${error instanceof Error ? error.message : 'unknown error'}`);
                });
        };

        const boundedPollMs = Math.min(this.intervalMs, MAX_SCHEDULE_POLL_MS);
        const pollMs = Math.max(1, boundedPollMs);

        this.initialTimer = setTimeout(runIfDue, this.initialDelayMs);
        this.initialTimer.unref();
        this.repeatTimer = setInterval(runIfDue, pollMs);
        this.repeatTimer.unref();
    }

    stopSchedule(): void {
        if (this.initialTimer !== undefined) {
            clearTimeout(this.initialTimer);
            this.initialTimer = undefined;
        }

        if (this.repeatTimer !== undefined) {
            clearInterval(this.repeatTimer);
            this.repeatTimer = undefined;
        }
    }

    async readLastReport(): Promise<MemoryMaintenanceReport | undefined> {
        const stored = await this.settings?.get(LAST_REPORT_SETTING_KEY);

        return parseStoredReport(stored);
    }

    async runScheduledIfDue(): Promise<MemoryMaintenanceReport | undefined> {
        if (!this.aiMemory.isReady()) {
            return undefined;
        }

        const lastRunRaw = await this.settings?.get(LAST_RUN_AT_SETTING_KEY);
        const lastRunMs = lastRunRaw === undefined ? Number.NaN : Date.parse(lastRunRaw);
        const nowMs = this.now()
            .getTime();

        if (!Number.isNaN(lastRunMs) && nowMs - lastRunMs < this.intervalMs) {
            return undefined;
        }

        return this.runCheck('scheduled');
    }

    async runCheck(trigger: 'scheduled' | 'manual'): Promise<MemoryMaintenanceReport> {
        if (this.runningCheck !== undefined) {
            return this.runningCheck;
        }

        const serverBaseUrl = this.aiMemory.serverBaseUrl();
        const baseUrl = this.aiMemory.isReady() ? resolveMemoryBaseUrl(serverBaseUrl) : undefined;

        if (baseUrl === undefined) {
            throw new Error('Long-term memory is not ready yet.');
        }

        const checkPromise = this.executeCheck(baseUrl, trigger)
            .finally(() => {
                if (this.runningCheck === checkPromise) {
                    this.runningCheck = undefined;
                }
            });

        this.runningCheck = checkPromise;

        return checkPromise;
    }

    private async executeCheck(baseUrl: string, trigger: 'scheduled' | 'manual'): Promise<MemoryMaintenanceReport> {
        const ranAt = this.now()
            .toISOString();
        const bots = await this.listBots();
        const botSummaryPromises = bots.map(bot => this.checkBot(baseUrl, bot));
        const botSummaries = await Promise.all(botSummaryPromises);
        const totalLintFindings = botSummaries.reduce((sum, item) => sum + item.lintFindings.length, 0);
        const totalSweepCandidates = botSummaries.reduce((sum, item) => sum + countSweepCandidates(item.sweep), 0);
        const hasActionableItems = botSummaries.some(item => item.hasActionableItems);
        const report: MemoryMaintenanceReport = {
            ranAt,
            trigger,
            dryRun: true,
            totalLintFindings,
            totalSweepCandidates,
            hasActionableItems,
            bots: botSummaries,
        };

        await this.persistReport(report);

        if (trigger === 'scheduled' && report.hasActionableItems && this.onActionableReport !== undefined) {
            const fingerprint = computeReportFingerprint(report);
            const previousFingerprint = await this.settings?.get(LAST_FINGERPRINT_SETTING_KEY);

            if (fingerprint !== previousFingerprint) {
                const noticeText = formatMaintenanceNotice(report);

                await this.onActionableReport(report, noticeText);
                await this.settings?.set(LAST_FINGERPRINT_SETTING_KEY, fingerprint);
            }
        }

        return report;
    }

    private async persistReport(report: MemoryMaintenanceReport): Promise<void> {
        if (this.settings === undefined) {
            return;
        }

        const serializedReport = JSON.stringify(report);

        await Promise.all([
            this.settings.set(LAST_REPORT_SETTING_KEY, serializedReport),
            this.settings.set(LAST_RUN_AT_SETTING_KEY, report.ranAt),
        ]);
    }

    private async checkBot(baseUrl: string, bot: NamedBot): Promise<BotMemoryMaintenanceSummary> {
        // Both lint (dry_run: true, no_llm: true) and forget sweep (dry_run: true) stay strictly report-only.
        const [lintJson, sweepJson] = await Promise.all([
            this.postAdminJson(`${baseUrl}/admin/lint`, {
                workspace: AI_MEMORY_WORKSPACE,
                project: bot.id,
                dry_run: true,
                no_llm: true,
            }),
            this.postAdminJson(`${baseUrl}/admin/forget-sweep`, {
                workspace: AI_MEMORY_WORKSPACE,
                project: bot.id,
                dry_run: true,
            }),
        ]);
        const lintFindings = parseLintFindings(lintJson);
        const sweep = parseSweepSummary(sweepJson);
        const hasActionableItems = lintFindings.length > 0 || countSweepCandidates(sweep) > 0;

        return {
            botId: bot.id,
            botName: bot.name,
            lintFindings,
            sweep,
            hasActionableItems,
        };
    }

    private async postAdminJson(url: string, payload: Record<string, unknown>): Promise<unknown> {
        let response: Response;

        try {
            response = await this.fetchFunction(url, {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'accept': 'application/json' },
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(this.timeoutMs),
            });
        } catch {
            throw new Error('Could not reach the local memory server.');
        }

        // A 404 means this bot has no memory project yet, which is clean rather than an error.
        if (response.status === 404) {
            void response.body?.cancel()
                .catch(() => undefined);

            return undefined;
        }

        if (!response.ok) {
            void response.body?.cancel()
                .catch(() => undefined);

            throw new Error(`Memory health check returned status ${String(response.status)}.`);
        }

        return response.json();
    }
}

export {
    AiMemoryMaintenanceService,
    DEFAULT_INITIAL_DELAY_MS,
    DEFAULT_MAINTENANCE_INTERVAL_MS,
    LAST_FINGERPRINT_SETTING_KEY,
    LAST_REPORT_SETTING_KEY,
    LAST_RUN_AT_SETTING_KEY,
    computeReportFingerprint,
    formatMaintenanceNotice,
    parseLintFindings,
    parseSweepSummary,
};
export type { AiMemoryMaintenanceServiceOptions, MaintenanceMemoryService };
