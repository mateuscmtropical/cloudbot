import { describe, expect, it, vi } from 'vitest';

import { AiMemoryMaintenanceService, formatMaintenanceNotice } from './AiMemoryMaintenanceService.ts';

function makeStore(): {
    get: (key: string) => Promise<string | undefined>;
    set: (key: string, value: string) => Promise<void>;
} {
    const map = new Map<string, string>();

    return {
        get: key => Promise.resolve(map.get(key)),
        set: (key, value) => {
            map.set(key, value);

            return Promise.resolve();
        },
    };
}

describe('AiMemoryMaintenanceService', () => {
    it('runs deterministic lint (no_llm: true) and strictly dry-run forget sweep across bots, treating 404 projects as clean', async () => {
        const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
        const fetchMock = vi.fn<typeof fetch>()
            .mockImplementation((input, init) => {
                const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
                const rawBody = typeof init?.body === 'string' ? init.body : '{}';
                const body = JSON.parse(rawBody) as Record<string, unknown>;

                requests.push({ url, body });

                if (body.project === 'bot-empty') {
                    return Promise.resolve(new Response(JSON.stringify({ error: 'not found' }), { status: 404 }));
                }

                if (url.endsWith('/admin/lint')) {
                    return Promise.resolve(new Response(JSON.stringify({
                        findings: [
                            { kind: 'duplicate', severity: 'warning', message: 'Two pages share the title Deploy.', pages: ['notes/a.md', 'notes/b.md'] },
                        ],
                    }), { status: 200 }));
                }

                return Promise.resolve(new Response(JSON.stringify({
                    dry_run: true,
                    candidates_evaluated: 4,
                    evicted: [{ path: 'sessions/old.md' }],
                    compacted: [],
                    merged: [],
                    expired: [],
                    observations_prunable: 12,
                    ledgers_prunable: 0,
                }), { status: 200 }));
            });

        const notices: string[] = [];
        const settings = makeStore();
        const service = new AiMemoryMaintenanceService({
            aiMemory: { serverBaseUrl: () => 'http://127.0.0.1:9226', isReady: () => true },
            listBots: () => Promise.resolve([
                { id: 'bot-1', name: 'Ana' },
                { id: 'bot-empty', name: 'NewBot' },
            ]),
            settings,
            fetchFunction: fetchMock,
            now: () => new Date('2026-12-25T10:00:00.000Z'),
            onActionableReport: (_report, summary) => {
                notices.push(summary);
            },
        });

        const report = await service.runCheck('scheduled');

        expect(report.dryRun)
            .toBe(true);
        expect(report.totalLintFindings)
            .toBe(1);
        expect(report.totalSweepCandidates)
            .toBe(1);
        expect(report.hasActionableItems)
            .toBe(true);
        expect(notices)
            .toHaveLength(1);
        expect(notices[0])
            .toContain('Nothing was deleted');
        expect(notices[0])
            .toContain('Ana');

        const lintCalls = requests.filter(request => request.url.endsWith('/admin/lint'));
        const sweepCalls = requests.filter(request => request.url.endsWith('/admin/forget-sweep'));

        expect(lintCalls.every(request => request.body.no_llm === true && request.body.dry_run === true))
            .toBe(true);
        expect(sweepCalls.every(request => request.body.dry_run === true))
            .toBe(true);

        // Repeating the exact same findings on a later scheduled run does not spam the owner again.
        await service.runCheck('scheduled');
        expect(notices)
            .toHaveLength(1);

        // Manual runs update the persisted report without sending a duplicate push notice.
        const manual = await service.runCheck('manual');

        expect(manual.trigger)
            .toBe('manual');
        expect(await service.readLastReport())
            .toEqual(manual);
        expect(notices)
            .toHaveLength(1);
    });

    it('respects the schedule interval in runScheduledIfDue and throws when the memory server returns 500', async () => {
        let currentTime = new Date('2026-12-25T00:00:00.000Z');
        const settings = makeStore();
        let status = 200;
        const fetchMock = vi.fn<typeof fetch>()
            .mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ findings: [] }), { status })));
        const service = new AiMemoryMaintenanceService({
            aiMemory: { serverBaseUrl: () => 'http://127.0.0.1:9226', isReady: () => true },
            listBots: () => Promise.resolve([{ id: 'bot-1', name: 'Ana' }]),
            settings,
            intervalMs: 60_000,
            fetchFunction: fetchMock,
            now: () => currentTime,
        });

        const first = await service.runScheduledIfDue();

        expect(first?.hasActionableItems)
            .toBe(false);

        // Too soon for the next scheduled run.
        currentTime = new Date('2026-12-25T00:00:30.000Z');
        expect(await service.runScheduledIfDue())
            .toBeUndefined();

        // Due again after intervalMs, and errors surface instead of pretending the report is clean.
        currentTime = new Date('2026-12-25T00:02:00.000Z');
        status = 500;
        await expect(service.runScheduledIfDue())
            .rejects.toThrow('status 500');
    });

    it('formats concise notices naming affected bots', () => {
        const notice = formatMaintenanceNotice({
            ranAt: '2026-12-25T10:00:00.000Z',
            trigger: 'scheduled',
            dryRun: true,
            totalLintFindings: 2,
            totalSweepCandidates: 1,
            hasActionableItems: true,
            bots: [
                {
                    botId: 'bot-1',
                    botName: 'Ana',
                    lintFindings: [{ kind: 'empty', severity: 'warning', message: 'Empty page', pages: ['a.md'] }],
                    sweep: {
                        candidatesEvaluated: 1,
                        evictedCount: 1,
                        compactedCount: 0,
                        mergedCount: 0,
                        expiredCount: 0,
                        observationsPrunable: 0,
                        ledgersPrunable: 0,
                        evictedPages: ['sessions/1.md'],
                        expiredPages: [],
                    },
                    hasActionableItems: true,
                },
            ],
        });

        expect(notice)
            .toContain('2 memory lint issues and 1 stale page candidate (Ana)');
        expect(notice)
            .toContain('Nothing was deleted.');
    });

    it('shares a single in-flight check across overlapping calls and retries failed notifications', async () => {
        let releaseFetch: (() => void) | undefined;
        let fetchCount = 0;
        const fetchMock = vi.fn<typeof fetch>()
            .mockImplementation((input) => {
                fetchCount += 1;
                const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

                return new Promise<Response>((resolve) => {
                    const respond = (): void => {
                        if (url.endsWith('/admin/lint')) {
                            resolve(new Response(JSON.stringify({
                                findings: [{ kind: 'empty', severity: 'warning', message: 'Empty', pages: ['a.md'] }],
                            }), { status: 200 }));

                            return;
                        }

                        resolve(new Response(JSON.stringify({ dry_run: true, candidates_evaluated: 0 }), { status: 200 }));
                    };

                    if (fetchCount === 1) {
                        releaseFetch = respond;
                    } else {
                        respond();
                    }
                });
            });

        let shouldFailNotice = true;
        const notices: string[] = [];
        const service = new AiMemoryMaintenanceService({
            aiMemory: { serverBaseUrl: () => 'http://127.0.0.1:9226', isReady: () => true },
            listBots: () => Promise.resolve([{ id: 'bot-1', name: 'Ana' }]),
            settings: makeStore(),
            fetchFunction: fetchMock,
            now: () => new Date('2026-12-25T12:00:00.000Z'),
            onActionableReport: (_report, summary) => {
                if (shouldFailNotice) {
                    shouldFailNotice = false;
                    throw new Error('push failed');
                }

                notices.push(summary);
            },
        });

        const firstPromise = service.runCheck('scheduled');
        const overlappingPromise = service.runCheck('manual');

        // Let the blocked request resolve. The first run fails during notification so the fingerprint is not saved.
        await Promise.resolve();
        await Promise.resolve();
        releaseFetch?.();

        await expect(firstPromise)
            .rejects.toThrow('push failed');
        await expect(overlappingPromise)
            .rejects.toThrow('push failed');
        expect(fetchCount)
            .toBe(2);

        // Next scheduled run succeeds and delivers the notification because the fingerprint was not saved on failure.
        const retried = await service.runCheck('scheduled');

        expect(retried.hasActionableItems)
            .toBe(true);
        expect(notices)
            .toHaveLength(1);
    });
});
