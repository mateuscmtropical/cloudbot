import { describe, expect, it, vi } from 'vitest';

import type { MemoryMaintenanceReport, MemoryProfileOverview } from '../../shared/memorySettingsTypes.ts';
import {
    MemoryProfileForbiddenError,
    MemoryProfileValidationError,
} from './AiMemoryProfileClient.ts';
import { MemorySettings } from './MemorySettings.ts';
import { createMemorySettingsRoutes } from './createMemorySettingsRoutes.ts';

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

function sampleProfile(isGroup = false): MemoryProfileOverview {
    return {
        enabled: !isGroup,
        isGroup,
        entriesCount: isGroup ? 0 : 1,
        digestBytes: isGroup ? 0 : 80,
        entries: isGroup ? [] : [{ path: 'profile/style.md', category: 'style', statement: 'Keep answers short.' }],
        doNotRecord: isGroup ? [] : ['salary'],
    };
}

function sampleReport(): MemoryMaintenanceReport {
    return {
        ranAt: '2026-12-25T10:00:00.000Z',
        trigger: 'manual',
        dryRun: true,
        totalLintFindings: 0,
        totalSweepCandidates: 0,
        hasActionableItems: false,
        bots: [],
    };
}

describe('createMemorySettingsRoutes', () => {
    it('returns settings overview and updates per-bot capture toggles and observation retention', async () => {
        const memorySettings = new MemorySettings(makeStore());
        const applyRetentionDays = vi.fn(() => Promise.resolve());
        const routes = createMemorySettingsRoutes({
            memorySettings,
            profileClient: {
                readOverview: () => Promise.resolve(sampleProfile()),
                saveDoNotRecord: rules => Promise.resolve({ ...sampleProfile(), doNotRecord: [...rules] }),
                deleteEntry: () => Promise.resolve({ ...sampleProfile(), entries: [], entriesCount: 0 }),
            },
            maintenance: {
                readLastReport: () => Promise.resolve(undefined),
                runCheck: () => Promise.resolve(sampleReport()),
            },
            listBots: () => Promise.resolve([{ id: 'bot-1', name: 'Ana' }]),
            isServiceReady: () => true,
            applyRetentionDays,
        });

        const getResponse = await routes.request('/api/memory/settings');

        expect(getResponse.status)
            .toBe(200);
        const overview = await getResponse.json() as { observationRetentionDays: number; bots: Array<{ botId: string; captureEnabled: boolean }> };

        expect(overview.observationRetentionDays)
            .toBe(90);
        expect(overview.bots)
            .toEqual([{ botId: 'bot-1', botName: 'Ana', captureEnabled: true }]);

        const patchToggle = await routes.request('/api/memory/settings', {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ botCapture: { botId: 'bot-1', enabled: false }, observationRetentionDays: 30 }),
        });

        expect(patchToggle.status)
            .toBe(200);
        expect(applyRetentionDays)
            .toHaveBeenCalledWith(30);
        expect(await memorySettings.isCaptureEnabled('bot-1'))
            .toBe(false);

        const unknownBot = await routes.request('/api/memory/settings', {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ botCapture: { botId: 'missing', enabled: false } }),
        });

        expect(unknownBot.status)
            .toBe(404);

        const badRetention = await routes.request('/api/memory/settings', {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ observationRetentionDays: 2 }),
        });

        expect(badRetention.status)
            .toBe(400);
    });

    it('supports owner profile blocklist updates, entry removal, manual health checks and error mapping', async () => {
        const saveDoNotRecord = vi.fn((rules: readonly string[]) => Promise.resolve({ ...sampleProfile(), doNotRecord: [...rules] }));
        const deleteEntry = vi.fn((path: string) => {
            if (path === 'bad') {
                return Promise.reject(new MemoryProfileValidationError('Invalid path.'));
            }

            return Promise.resolve({ ...sampleProfile(), entries: [], entriesCount: 0 });
        });
        const runCheck = vi.fn(() => Promise.resolve(sampleReport()));
        const routes = createMemorySettingsRoutes({
            memorySettings: new MemorySettings(makeStore()),
            profileClient: {
                readOverview: () => Promise.resolve(sampleProfile()),
                saveDoNotRecord,
                deleteEntry,
            },
            maintenance: {
                readLastReport: () => Promise.resolve(undefined),
                runCheck,
            },
            listBots: () => Promise.resolve([]),
            isServiceReady: () => true,
            applyRetentionDays: () => Promise.resolve(),
        });

        const putRules = await routes.request('/api/memory/profile/do-not-record', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ rules: ['salary', 'phone'] }),
        });

        expect(putRules.status)
            .toBe(200);
        expect(saveDoNotRecord)
            .toHaveBeenCalledWith(['salary', 'phone']);

        const badDelete = await routes.request('/api/memory/profile/entries', {
            method: 'DELETE',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ path: 'bad' }),
        });

        expect(badDelete.status)
            .toBe(400);

        const okDelete = await routes.request('/api/memory/profile/entries', {
            method: 'DELETE',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ path: 'profile/style.md' }),
        });

        expect(okDelete.status)
            .toBe(200);

        const runResponse = await routes.request('/api/memory/maintenance/run', { method: 'POST' });

        expect(runResponse.status)
            .toBe(200);
        expect(runCheck)
            .toHaveBeenCalledWith('manual');
    });

    it('restricts mutating settings routes to owners and admins in shared groups and forbids profile writes', async () => {
        const routes = createMemorySettingsRoutes({
            memorySettings: new MemorySettings(makeStore()),
            profileClient: {
                readOverview: () => Promise.resolve(sampleProfile(true)),
                saveDoNotRecord: () => Promise.reject(new MemoryProfileForbiddenError('Off in groups.')),
                deleteEntry: () => Promise.reject(new MemoryProfileForbiddenError('Off in groups.')),
            },
            maintenance: {
                readLastReport: () => Promise.resolve(undefined),
                runCheck: () => Promise.resolve(sampleReport()),
            },
            listBots: () => Promise.resolve([{ id: 'bot-1', name: 'GroupBot' }]),
            isServiceReady: () => true,
            applyRetentionDays: () => Promise.resolve(),
            isGroup: true,
            readActing: () => ({ name: 'Alex', role: 'member' }),
        });

        const getRes = await routes.request('/api/memory/settings');

        expect(getRes.status)
            .toBe(200);
        const overview = await getRes.json() as { canManage: boolean; isGroup: boolean };

        expect(overview.canManage)
            .toBe(false);
        expect(overview.isGroup)
            .toBe(true);

        expect((await routes.request('/api/memory/settings', {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ observationRetentionDays: 30 }),
        })).status)
            .toBe(403);
        expect((await routes.request('/api/memory/maintenance/run', { method: 'POST' })).status)
            .toBe(403);
    });

    it('validates both fields before mutating in PATCH and catches applyRetentionDays errors', async () => {
        const settings = new MemorySettings(makeStore());
        const routes = createMemorySettingsRoutes({
            memorySettings: settings,
            profileClient: {
                readOverview: () => Promise.resolve(sampleProfile(false)),
                saveDoNotRecord: () => Promise.resolve(sampleProfile(false)),
                deleteEntry: () => Promise.resolve(sampleProfile(false)),
            },
            maintenance: {
                readLastReport: () => Promise.resolve(undefined),
                runCheck: () => Promise.resolve(sampleReport()),
            },
            listBots: () => Promise.resolve([{ id: 'bot-1', name: 'Ana' }]),
            isServiceReady: () => true,
            applyRetentionDays: () => Promise.reject(new Error('restart failed')),
        });

        const invalidCombined = await routes.request('/api/memory/settings', {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                botCapture: { botId: 'bot-1', enabled: false },
                observationRetentionDays: 2,
            }),
        });

        expect(invalidCombined.status)
            .toBe(400);
        expect(await settings.isCaptureEnabled('bot-1'))
            .toBe(true);

        const applyFailure = await routes.request('/api/memory/settings', {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ observationRetentionDays: 30 }),
        });

        expect(applyFailure.status)
            .toBe(503);
        expect(await applyFailure.json())
            .toEqual({ error: 'restart failed' });
    });
});
