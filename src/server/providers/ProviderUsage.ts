import type { ProviderUsageSummary, ProviderUsageWindow } from '../../shared/providerTypes.ts';
import { baseProviderOf, fallbackProviderAccountLabel } from './providerAccounts.ts';
import type { ProviderAccountId } from './providerAccounts.ts';

// Reads one provider's plan usage through its own CLI. An empty list means the CLI gave no usage.
type UsageSource = () => Promise<ProviderUsageWindow[]>;

// Asking a CLI can take several seconds, and a page and the bot's tool may ask close together.
const USAGE_FRESH_MS = 60_000;
// A provider that previously returned real limits retries quickly after a transient empty read instead of staying empty for a minute.
const EMPTY_RETRY_AFTER_GOOD_MS = 5_000;
// Bounding simultaneous usage CLIs keeps a small VPS from timing them out under CPU contention.
const MAX_CONCURRENT_USAGE_READS = 2;
const MINUTES_PER_HOUR = 60;
const MINUTES_PER_DAY = 1440;
const MAX_RESET_TEXT = 80;

// One line of the Claude Code `/usage` text, such as "Current session: 25% used · resets Nov 7, 11pm (America/Sao_Paulo)".
// It is read only when the CLI does not know get_usage. Checked against claude 2.1.319. The reset time is local text, so it stays text. A new wording makes the line drop out,
// and a provider with no matching line shows as not available.
const CLAUDE_USAGE_LINE = /^Current ([^:]+):\s*(\d+(?:\.\d+)?)% used(?:\s*·\s*resets\s+(.+))?$/;

function capitalize(text: string): string {
    const first = text.charAt(0);
    const rest = text.slice(1);

    return first.toUpperCase() + rest;
}

function parseClaudeUsage(text: string): ProviderUsageWindow[] {
    return text.split('\n')
        .map(line => line.trim())
        .map(line => CLAUDE_USAGE_LINE.exec(line))
        .filter((match): match is RegExpExecArray => match !== null)
        .map(match => ({
            label: capitalize(match[1] ?? ''),
            usedPercent: Number(match[2]),
            resetsAt: null,
            resetsText: match[3] === undefined ? null : match[3].slice(0, MAX_RESET_TEXT),
        }));
}

function readRecord(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function readNumber(value: unknown): number | undefined {
    const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;

    return typeof number === 'number' && Number.isFinite(number) ? number : undefined;
}

function readTime(value: unknown): number | null {
    const time = typeof value === 'string' ? Date.parse(value) : Number.NaN;

    return Number.isFinite(time) ? time : null;
}

function toUsedPercent(percent: number): number {
    const atLeastZero = Math.max(0, percent);
    const kept = Math.min(100, atLeastZero);

    return Math.round(kept * 10) / 10;
}

const CLAUDE_WINDOWS = [
    ['five_hour', 'Session'],
    ['seven_day', 'Week (all models)'],
    ['seven_day_opus', 'Week (Opus)'],
    ['seven_day_sonnet', 'Week (Sonnet)'],
] as const;

const CLAUDE_LIMIT_LABELS: Record<string, string> = { session: 'Session', weekly_all: 'Week (all models)' };

// A limit of one model or one surface carries its own name. A kind that is new keeps the name the server gives it.
function describeClaudeLimit(limit: Record<string, unknown>): string {
    const scope = readRecord(limit.scope);
    const scopeName = readRecord(scope.model).display_name ?? readRecord(scope.surface).display_name;
    const kind = typeof limit.kind === 'string' ? limit.kind : 'limit';
    const kindWords = kind.replaceAll('_', ' ');
    const kindLabel = capitalize(kindWords);
    const group = limit.group === 'weekly' ? 'Week' : kindLabel;

    return typeof scopeName === 'string' ? `${group} (${scopeName})` : CLAUDE_LIMIT_LABELS[kind] ?? kindLabel;
}

// Reads the answer of the `get_usage` control request (claude 2.1.356). The rows of `limits` are the ones the server
// reports, in its order. An answer without them has one field per window instead.
function parseClaudeUsageData(data: unknown): ProviderUsageWindow[] {
    const rateLimits = readRecord(readRecord(data).rate_limits);
    const limits: unknown[] = Array.isArray(rateLimits.limits) ? rateLimits.limits : [];
    const rows = limits.map(readRecord)
        .map(limit => ({ label: describeClaudeLimit(limit), percent: readNumber(limit.percent), resetsAt: readTime(limit.resets_at) }));
    const modelRows: unknown[] = Array.isArray(rateLimits.model_scoped) ? rateLimits.model_scoped : [];
    const windowRows = [
        ...CLAUDE_WINDOWS.map(([key, label]) => ({ label, window: readRecord(rateLimits[key]) })),
        ...modelRows.map(readRecord)
            .map(window => ({ label: `Week (${String(window.display_name)})`, window })),
    ].map(({ label, window }) => ({ label, percent: readNumber(window.utilization), resetsAt: readTime(window.resets_at) }));
    const extraUsage = readRecord(rateLimits.extra_usage);
    const extraPercent = extraUsage.is_enabled === true ? readNumber(extraUsage.utilization) : undefined;
    const shownRows = rows.length > 0 ? rows : windowRows;

    return [...shownRows, { label: 'Extra usage', percent: extraPercent, resetsAt: null }]
        .flatMap(({ label, percent, resetsAt }) => (percent === undefined ? [] : [{ label, usedPercent: toUsedPercent(percent), resetsAt, resetsText: null }]));
}

function describeWindowLength(minutes: number | null): string {
    if (minutes === null || minutes <= 0) {
        return 'Limit';
    }

    if (minutes === MINUTES_PER_DAY * 7) {
        return 'Weekly limit';
    }

    if (minutes % MINUTES_PER_DAY === 0) {
        return `${String(minutes / MINUTES_PER_DAY)} day limit`;
    }

    if (minutes % MINUTES_PER_HOUR === 0) {
        return `${String(minutes / MINUTES_PER_HOUR)} hour limit`;
    }

    return `${String(minutes)} minute limit`;
}

function readCodexWindow(value: unknown, prefix: string): ProviderUsageWindow | undefined {
    const window = readRecord(value);

    if (typeof window.usedPercent !== 'number') {
        return undefined;
    }

    const minutes = typeof window.windowDurationMins === 'number' ? window.windowDurationMins : null;
    // Codex sends the reset in epoch seconds.
    const resetsAt = typeof window.resetsAt === 'number' ? window.resetsAt * 1000 : null;

    return { label: `${prefix}${describeWindowLength(minutes)}`, usedPercent: window.usedPercent, resetsAt, resetsText: null };
}

// Reads the answer of `account/rateLimits/read` (codex-cli 0.166.0). A model with its own quota has its own bucket,
// so the buckets are named when there are several.
function parseCodexRateLimits(result: unknown): ProviderUsageWindow[] {
    const answer = readRecord(result);
    const bucketsById = readRecord(answer.rateLimitsByLimitId);
    const buckets = Object.values(bucketsById);
    const snapshots = buckets.length > 0 ? buckets : [answer.rateLimits];
    const isSeveral = snapshots.length > 1;

    return snapshots.flatMap((snapshot) => {
        const record = readRecord(snapshot);
        const name = record.limitName ?? record.limitId;
        const prefix = isSeveral && typeof name === 'string' ? `${name}: ` : '';
        const windows = [readCodexWindow(record.primary, prefix), readCodexWindow(record.secondary, prefix)];

        return windows.filter((window): window is ProviderUsageWindow => window !== undefined);
    });
}

const COPILOT_SNAPSHOTS = [['premium_interactions', 'Premium requests'], ['chat', 'Chat'], ['completions', 'Completions']] as const;

// Reads the body of `GET https://api.github.com/copilot_internal/user`, the call the Copilot CLI makes (@github/copilot
// 1.0.12, checked in its app.js). A snapshot that is unlimited has nothing to show. All snapshots reset on the same day.
function parseCopilotUsage(body: unknown): ProviderUsageWindow[] {
    const answer = readRecord(body);
    const snapshots = readRecord(answer.quota_snapshots);
    const resetsAt = readTime(answer.quota_reset_date_utc) ?? readTime(answer.quota_reset_date);

    return COPILOT_SNAPSHOTS.flatMap(([key, label]) => {
        const snapshot = readRecord(snapshots[key]);
        const remaining = readNumber(snapshot.percent_remaining);

        if (snapshot.unlimited === true || snapshot.entitlement === -1 || remaining === undefined) {
            return [];
        }

        return [{ label, usedPercent: toUsedPercent(100 - remaining), resetsAt, resetsText: null }];
    });
}

const KIMI_LIMITS = [['limit_5h', '5 hour limit'], ['limit_7d', 'Weekly limit'], ['limit_month_total', 'Monthly limit']] as const;

// Reads the body of `GET https://api.kimi.com/coding/v1/usages`, the call behind `/usage` in Kimi Code 2.5.2. The ratio
// is a share from 0 to 1, as a number or a numeric string.
function parseKimiUsage(body: unknown): ProviderUsageWindow[] {
    const usages = readRecord(readRecord(body).usages);

    return KIMI_LIMITS.flatMap(([key, label]) => {
        const entry = readRecord(usages[key]);
        const ratio = readNumber(entry.used_ratio);

        return ratio === undefined ? [] : [{ label, usedPercent: toUsedPercent(ratio * 100), resetsAt: readTime(entry.reset_time), resetsText: null }];
    });
}

const AGY_WINDOW_LABELS: Record<string, string> = { 'weekly': 'Weekly limit', '5h': '5 hour limit' };

// Reads the JSON of `agy -p "/usage" --output-format json` (agy 1.5.3). It is a read-only command of print mode, so it
// spends no tokens. Each group of models shares its limits, so the group is named in front of each limit.
function parseAgyUsage(body: unknown): ProviderUsageWindow[] {
    const data = readRecord(readRecord(readRecord(body).command).data);
    const groups: unknown[] = Array.isArray(data.groups) ? data.groups : [];

    return groups.flatMap((group) => {
        const groupRecord = readRecord(group);
        const buckets: unknown[] = Array.isArray(groupRecord.buckets) ? groupRecord.buckets : [];
        const prefix = typeof groupRecord.name === 'string' ? `${groupRecord.name}: ` : '';

        return buckets.flatMap((bucket) => {
            const record = readRecord(bucket);
            const remaining = readNumber(record.remaining_fraction);
            const window = typeof record.window === 'string' ? AGY_WINDOW_LABELS[record.window] : undefined;
            const name = window ?? (typeof record.name === 'string' ? record.name : 'Limit');

            return remaining === undefined ? [] : [{ label: `${prefix}${name}`, usedPercent: toUsedPercent((1 - remaining) * 100), resetsAt: readTime(record.reset_time), resetsText: null }];
        });
    });
}

interface ProviderUsageOptions {
    sourceFor?: ((provider: ProviderAccountId) => UsageSource | undefined) | undefined;
    labelFor?: ((provider: ProviderAccountId) => string) | undefined;
    accountLabelFor?: ((provider: ProviderAccountId) => string | undefined) | undefined;
}

interface KeptUsageEntry {
    at: number;
    ttlMs: number;
    isEmpty: boolean;
    windows: Promise<ProviderUsageWindow[]>;
}

interface ProviderUsageReadOptions {
    // Re-reads providers whose cached entry resolved to no limits instead of returning the cached empty result.
    refreshEmpty?: boolean | undefined;
}

function runWithConcurrency<Item>(
    items: readonly Item[],
    concurrency: number,
    worker: (item: Item) => Promise<void>,
): Promise<void> {
    if (items.length === 0) {
        return Promise.resolve();
    }

    let nextIndex = 0;

    const runWorker = async (): Promise<void> => {
        if (nextIndex >= items.length) {
            return;
        }

        const currentIndex = nextIndex;

        nextIndex += 1;
        const item = items[currentIndex];

        if (item !== undefined) {
            await worker(item);
        }

        await runWorker();
    };

    const workerCount = Math.min(concurrency, items.length);
    const workers = Array.from({ length: workerCount }, () => runWorker());

    return Promise.all(workers)
        .then(() => undefined);
}

// Keeps the last usage of each provider account for a short time. A provider with no source and a source that fails both give no
// windows, and hasSource tells them apart. A failure is not kept, so the next ask tries again.
class ProviderUsage {
    private readonly kept = new Map<ProviderAccountId, KeptUsageEntry>();
    private readonly seenNonEmpty = new Set<ProviderAccountId>();
    private readonly concurrency: number;

    constructor(
        private readonly sources: Partial<Record<ProviderAccountId, UsageSource>>,
        private readonly options: ProviderUsageOptions = {},
    ) {
        this.concurrency = MAX_CONCURRENT_USAGE_READS;
    }

    clear(provider: ProviderAccountId): void {
        this.kept.delete(provider);
        this.seenNonEmpty.delete(provider);
    }

    async read(providers: ProviderAccountId[]): Promise<ProviderUsageSummary[]> {
        const byProvider = new Map<ProviderAccountId, ProviderUsageSummary>();

        await this.readStream(providers, (summary) => {
            byProvider.set(summary.provider, summary);
        });

        return providers.flatMap((provider) => {
            const summary = byProvider.get(provider);

            return summary === undefined ? [] : [summary];
        });
    }

    // Emits each provider's summary as soon as it finishes, in bounded parallel batches so a small VPS is not overwhelmed.
    async readStream(
        providers: ProviderAccountId[],
        onSummary: (summary: ProviderUsageSummary) => void,
        readOptions: ProviderUsageReadOptions = {},
    ): Promise<void> {
        if (readOptions.refreshEmpty === true) {
            providers.forEach((provider) => {
                if (this.kept.get(provider)?.isEmpty === true) {
                    this.kept.delete(provider);
                }
            });
        }

        const immediate: ProviderAccountId[] = [];
        const queued: ProviderAccountId[] = [];

        providers.forEach((provider) => {
            if (this.hasFreshEntry(provider) || this.sourceOf(provider) === undefined) {
                immediate.push(provider);
            } else {
                queued.push(provider);
            }
        });

        const immediateRuns = immediate.map(async (provider) => {
            const summary = await this.readOne(provider);

            onSummary(summary);
        });
        const immediateDone = Promise.all(immediateRuns);
        const queuedDone = runWithConcurrency(queued, this.concurrency, async (provider) => {
            const summary = await this.readOne(provider);

            onSummary(summary);
        });

        await Promise.all([immediateDone, queuedDone]);
    }

    private async readOne(provider: ProviderAccountId): Promise<ProviderUsageSummary> {
        const source = this.sourceOf(provider);
        const windows = await this.windowsOf(provider, source);
        const baseProvider = baseProviderOf(provider);
        const label = this.options.labelFor?.(provider) ?? fallbackProviderAccountLabel(provider);
        const accountLabel = this.options.accountLabelFor?.(provider);

        return {
            provider,
            ...(baseProvider === undefined || baseProvider === provider ? {} : { baseProvider }),
            ...(accountLabel === undefined ? {} : { accountLabel }),
            label,
            hasSource: source !== undefined,
            windows,
        };
    }

    private hasFreshEntry(provider: ProviderAccountId): boolean {
        const kept = this.kept.get(provider);

        return kept !== undefined && Date.now() - kept.at < kept.ttlMs;
    }

    private sourceOf(provider: ProviderAccountId): UsageSource | undefined {
        return this.options.sourceFor?.(provider) ?? this.sources[provider];
    }

    private windowsOf(provider: ProviderAccountId, source: UsageSource | undefined): Promise<ProviderUsageWindow[]> {
        if (source === undefined) {
            return Promise.resolve([]);
        }

        const kept = this.kept.get(provider);

        if (kept !== undefined && Date.now() - kept.at < kept.ttlMs) {
            return kept.windows;
        }

        const entry: KeptUsageEntry = {
            at: Date.now(),
            ttlMs: USAGE_FRESH_MS,
            isEmpty: false,
            windows: Promise.resolve([]),
        };
        const windows = source()
            .then((loaded) => {
                if (loaded.length > 0) {
                    this.seenNonEmpty.add(provider);
                    entry.ttlMs = USAGE_FRESH_MS;
                    entry.isEmpty = false;
                } else {
                    entry.isEmpty = true;
                    if (this.seenNonEmpty.has(provider)) {
                        // A provider that previously reported real limits should retry soon after a transient empty read.
                        entry.ttlMs = EMPTY_RETRY_AFTER_GOOD_MS;
                    }
                }

                return loaded;
            })
            .catch(() => {
                // The CLI could not answer, for example while signed out. The caller shows "not available".
                if (this.kept.get(provider)?.windows === windows) {
                    this.kept.delete(provider);
                }

                return [];
            });

        entry.windows = windows;
        this.kept.set(provider, entry);

        return windows;
    }
}

// The text the bot reads, and the same words the web page shows.
function describeProviderUsage(summaries: ProviderUsageSummary[]): string {
    if (summaries.length === 0) {
        return 'No provider is connected.';
    }

    const lines = summaries.map((summary) => {
        if (summary.windows.length === 0) {
            return `${summary.label}: ${summary.hasSource ? 'could not be read now' : 'not available for this provider'}.`;
        }

        const windows = summary.windows.map((window) => {
            const resetsAtDate = window.resetsAt === null ? undefined : new Date(window.resetsAt);
            const resets = resetsAtDate?.toISOString() ?? window.resetsText;

            return `${window.label} ${String(window.usedPercent)}% used${resets === null ? '' : `, resets ${resets}`}`;
        });

        return `${summary.label}: ${windows.join('. ')}.`;
    });

    return lines.join('\n');
}

export { ProviderUsage, describeProviderUsage, parseAgyUsage, parseClaudeUsage, parseClaudeUsageData, parseCodexRateLimits, parseCopilotUsage, parseKimiUsage };
export type { ProviderUsageOptions, ProviderUsageReadOptions, UsageSource };
