import { Hono } from 'hono';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';

import type { ActingPerson } from '../access/hubSession.ts';
import { VoiceCallKeyError } from './VoiceCallConfig.ts';
import type { VoiceCallConfig } from './VoiceCallConfig.ts';

interface VoiceCallRoutesOptions {
    config: VoiceCallConfig;
    isGroup?: boolean | undefined;
    readActing?: ((context: Context) => ActingPerson | undefined) | undefined;
}

const MAX_BODY_BYTES = 16 * 1024;
const OWNER_ONLY_ERROR = { error: 'Only the group owner can manage the voice API key.' };
const INVALID_KEY_BODY = { error: 'Send a non-empty "apiKey" string.' };
const INVALID_SETTINGS_BODY = { error: 'Send a valid voice, speed or language setting.' };
const BODY_TOO_LARGE = { error: 'The request body is too large.' };

function canManageVoiceKey(options: VoiceCallRoutesOptions, context: Context): boolean {
    if (options.isGroup !== true) {
        return true;
    }

    return options.readActing?.(context)?.role === 'owner';
}

function readJsonObject(context: Context): Promise<Record<string, unknown> | undefined> {
    return context.req.json()
        .then((body: unknown) => (typeof body === 'object' && body !== null && !Array.isArray(body) ? body as Record<string, unknown> : undefined))
        .catch(() => undefined);
}

function createVoiceCallRoutes(options: VoiceCallRoutesOptions): Hono {
    const routes = new Hono();
    const onTooLarge = (context: Context): Response => context.json(BODY_TOO_LARGE, 413);
    const jsonLimit = bodyLimit({ maxSize: MAX_BODY_BYTES, onError: onTooLarge });

    routes.get('/api/voice/live/config', async (context) => {
        const canManage = canManageVoiceKey(options, context);
        const status = await options.config.getStatus(canManage);

        context.header('Cache-Control', 'no-store');

        return context.json(status);
    });

    routes.put('/api/voice/live/key', jsonLimit, async (context) => {
        const canManage = canManageVoiceKey(options, context);

        if (!canManage) {
            return context.json(OWNER_ONLY_ERROR, 403);
        }

        const payload = await readJsonObject(context);
        const apiKey = payload?.apiKey;

        if (typeof apiKey !== 'string' || apiKey.trim() === '') {
            return context.json(INVALID_KEY_BODY, 400);
        }

        try {
            const status = await options.config.saveApiKey(apiKey, canManage);

            context.header('Cache-Control', 'no-store');

            return context.json(status);
        } catch (error: unknown) {
            if (error instanceof VoiceCallKeyError) {
                return context.json({ error: error.message }, error.statusCode);
            }

            // Never log the request payload or raw error because it could include key data.
            return context.json({ error: 'Could not save the voice API key. Try again.' }, 500);
        }
    });

    routes.delete('/api/voice/live/key', async (context) => {
        const canManage = canManageVoiceKey(options, context);

        if (!canManage) {
            return context.json(OWNER_ONLY_ERROR, 403);
        }

        const status = await options.config.removeApiKey(canManage);

        context.header('Cache-Control', 'no-store');

        return context.json(status);
    });

    routes.put('/api/voice/live/settings', jsonLimit, async (context) => {
        const payload = await readJsonObject(context);

        if (payload === undefined) {
            return context.json(INVALID_SETTINGS_BODY, 400);
        }

        const updated = await options.config.updateSettings(payload);

        if (updated === undefined) {
            return context.json(INVALID_SETTINGS_BODY, 400);
        }

        return context.json({ settings: updated });
    });

    return routes;
}

export { createVoiceCallRoutes };
export type { VoiceCallRoutesOptions };
