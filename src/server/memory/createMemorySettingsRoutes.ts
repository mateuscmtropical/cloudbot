import { Hono } from 'hono';
import type { Context } from 'hono';

import type { ActingPerson } from '../access/hubSession.ts';
import type { MemorySettingsOverview } from '../../shared/memorySettingsTypes.ts';
import type { AiMemoryMaintenanceService } from './AiMemoryMaintenanceService.ts';
import {
    MemoryProfileForbiddenError,
    MemoryProfileUnavailableError,
    MemoryProfileValidationError,
} from './AiMemoryProfileClient.ts';
import type { AiMemoryProfileClient } from './AiMemoryProfileClient.ts';
import { validateObservationRetentionDays } from './MemorySettings.ts';
import type { MemorySettings, NamedBot } from './MemorySettings.ts';

interface MemorySettingsRoutesOptions {
    memorySettings: Pick<MemorySettings, 'listBotCaptureSettings' | 'setCaptureEnabled' | 'getObservationRetentionDays' | 'setObservationRetentionDays'>;
    profileClient: Pick<AiMemoryProfileClient, 'readOverview' | 'saveDoNotRecord' | 'deleteEntry'>;
    maintenance: Pick<AiMemoryMaintenanceService, 'readLastReport' | 'runCheck'>;
    listBots: () => Promise<readonly NamedBot[]>;
    isServiceReady: () => boolean;
    applyRetentionDays: (days: number) => Promise<void>;
    readActing?: ((context: Context) => ActingPerson | undefined) | undefined;
    isGroup?: boolean | undefined;
}

const BAD_REQUEST = 400;
const FORBIDDEN = 403;
const NOT_FOUND = 404;
const SERVICE_UNAVAILABLE = 503;
const ADMIN_ONLY_MESSAGE = 'Only a group owner or admin can change shared memory settings.';

function canManageSettings(context: Context, options: MemorySettingsRoutesOptions): boolean {
    if (options.isGroup !== true) {
        return true;
    }

    const acting = options.readActing?.(context);

    return acting?.role === 'owner' || acting?.role === 'admin';
}

function readErrorText(error: unknown, fallback: string): string {
    if (error instanceof Error && error.message.trim() !== '') {
        return error.message;
    }

    return fallback;
}

async function readOverview(options: MemorySettingsRoutesOptions, canManage: boolean): Promise<MemorySettingsOverview> {
    const bots = await options.listBots();
    const [observationRetentionDays, botCaptureSettings, profile, lastMaintenanceReport] = await Promise.all([
        options.memorySettings.getObservationRetentionDays(),
        options.memorySettings.listBotCaptureSettings(bots),
        options.profileClient.readOverview(),
        options.maintenance.readLastReport(),
    ]);

    return {
        isGroup: options.isGroup === true,
        canManage,
        isServiceReady: options.isServiceReady(),
        observationRetentionDays,
        bots: botCaptureSettings,
        profile,
        ...(lastMaintenanceReport === undefined ? {} : { lastMaintenanceReport }),
    };
}

// Owner and group-admin routes for ai-memory capture toggles, retention, owner profile controls,
// and report-only maintenance checks. No bot tool reaches these routes.
function createMemorySettingsRoutes(options: MemorySettingsRoutesOptions): Hono {
    const routes = new Hono();

    routes.get('/api/memory/settings', async (context) => {
        const canManage = canManageSettings(context, options);
        const overview = await readOverview(options, canManage);

        return context.json(overview);
    });

    routes.patch('/api/memory/settings', async (context) => {
        if (!canManageSettings(context, options)) {
            return context.json({ error: ADMIN_ONLY_MESSAGE }, FORBIDDEN);
        }

        let body: unknown;

        try {
            body = await context.req.json();
        } catch {
            return context.json({ error: 'Invalid JSON request body.' }, BAD_REQUEST);
        }

        if (typeof body !== 'object' || body === null) {
            return context.json({ error: 'Invalid settings update.' }, BAD_REQUEST);
        }

        const record = body as Record<string, unknown>;
        const rawRetention = record.observationRetentionDays;
        const rawBotCapture = record.botCapture;

        if (rawRetention === undefined && rawBotCapture === undefined) {
            return context.json({ error: 'Send observationRetentionDays or botCapture to update.' }, BAD_REQUEST);
        }

        let validBotCapture: { botId: string; enabled: boolean } | undefined;
        let validRetentionDays: number | undefined;

        if (rawBotCapture !== undefined) {
            if (typeof rawBotCapture !== 'object' || rawBotCapture === null) {
                return context.json({ error: 'botCapture must include botId and enabled.' }, BAD_REQUEST);
            }

            const captureRecord = rawBotCapture as Record<string, unknown>;
            const botId = typeof captureRecord.botId === 'string' ? captureRecord.botId.trim() : '';
            const enabled = captureRecord.enabled;

            if (botId === '' || typeof enabled !== 'boolean') {
                return context.json({ error: 'botCapture must include a valid botId and boolean enabled.' }, BAD_REQUEST);
            }

            const bots = await options.listBots();
            const exists = bots.some(bot => bot.id === botId);

            if (!exists) {
                return context.json({ error: 'Bot not found.' }, NOT_FOUND);
            }

            validBotCapture = { botId, enabled };
        }

        if (rawRetention !== undefined) {
            if (typeof rawRetention !== 'number') {
                return context.json({ error: 'observationRetentionDays must be a whole number.' }, BAD_REQUEST);
            }

            try {
                validRetentionDays = validateObservationRetentionDays(rawRetention);
            } catch (error: unknown) {
                return context.json({ error: readErrorText(error, 'Invalid observation retention setting.') }, BAD_REQUEST);
            }
        }

        if (validBotCapture !== undefined) {
            await options.memorySettings.setCaptureEnabled(validBotCapture.botId, validBotCapture.enabled);
        }

        if (validRetentionDays !== undefined) {
            const persistedDays = await options.memorySettings.setObservationRetentionDays(validRetentionDays);

            try {
                await options.applyRetentionDays(persistedDays);
            } catch (error: unknown) {
                return context.json({ error: readErrorText(error, 'Could not apply observation retention setting.') }, SERVICE_UNAVAILABLE);
            }
        }

        const overview = await readOverview(options, true);

        return context.json(overview);
    });

    routes.put('/api/memory/profile/do-not-record', async (context) => {
        if (!canManageSettings(context, options)) {
            return context.json({ error: ADMIN_ONLY_MESSAGE }, FORBIDDEN);
        }

        let body: unknown;

        try {
            body = await context.req.json();
        } catch {
            return context.json({ error: 'Invalid JSON request body.' }, BAD_REQUEST);
        }

        const record = typeof body === 'object' && body !== null ? body as Record<string, unknown> : {};
        const rules = record.rules;

        if (!Array.isArray(rules) || !rules.every(rule => typeof rule === 'string')) {
            return context.json({ error: 'rules must be an array of strings.' }, BAD_REQUEST);
        }

        try {
            const profile = await options.profileClient.saveDoNotRecord(rules);

            return context.json(profile);
        } catch (error: unknown) {
            if (error instanceof MemoryProfileForbiddenError) {
                return context.json({ error: error.message }, FORBIDDEN);
            }

            if (error instanceof MemoryProfileValidationError) {
                return context.json({ error: error.message }, BAD_REQUEST);
            }

            if (error instanceof MemoryProfileUnavailableError) {
                return context.json({ error: error.message }, SERVICE_UNAVAILABLE);
            }

            return context.json({ error: readErrorText(error, 'Could not save the profile blocklist.') }, SERVICE_UNAVAILABLE);
        }
    });

    routes.delete('/api/memory/profile/entries', async (context) => {
        if (!canManageSettings(context, options)) {
            return context.json({ error: ADMIN_ONLY_MESSAGE }, FORBIDDEN);
        }

        let body: unknown;

        try {
            body = await context.req.json();
        } catch {
            return context.json({ error: 'Invalid JSON request body.' }, BAD_REQUEST);
        }

        const record = typeof body === 'object' && body !== null ? body as Record<string, unknown> : {};
        const entryPath = record.path;

        if (typeof entryPath !== 'string' || entryPath.trim() === '') {
            return context.json({ error: 'Send the profile entry path to remove.' }, BAD_REQUEST);
        }

        try {
            const profile = await options.profileClient.deleteEntry(entryPath);

            return context.json(profile);
        } catch (error: unknown) {
            if (error instanceof MemoryProfileForbiddenError) {
                return context.json({ error: error.message }, FORBIDDEN);
            }

            if (error instanceof MemoryProfileValidationError) {
                return context.json({ error: error.message }, BAD_REQUEST);
            }

            if (error instanceof MemoryProfileUnavailableError) {
                return context.json({ error: error.message }, SERVICE_UNAVAILABLE);
            }

            return context.json({ error: readErrorText(error, 'Could not remove that profile item.') }, SERVICE_UNAVAILABLE);
        }
    });

    routes.post('/api/memory/maintenance/run', async (context) => {
        if (!canManageSettings(context, options)) {
            return context.json({ error: ADMIN_ONLY_MESSAGE }, FORBIDDEN);
        }

        try {
            const report = await options.maintenance.runCheck('manual');

            return context.json(report);
        } catch (error: unknown) {
            return context.json({ error: readErrorText(error, 'Could not run the memory health check.') }, SERVICE_UNAVAILABLE);
        }
    });

    return routes;
}

export { createMemorySettingsRoutes };
export type { MemorySettingsRoutesOptions };
