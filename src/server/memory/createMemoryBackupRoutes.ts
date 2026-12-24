import { Hono } from 'hono';
import type { Context } from 'hono';

import type { ActingPerson } from '../access/hubSession.ts';
import type { AiMemoryBackupService, RestoreBackupSource } from './AiMemoryBackupService.ts';
import {
    MemoryBackupBusyError,
    MemoryBackupNotFoundError,
    MemoryBackupValidationError,
} from './AiMemoryBackupService.ts';

interface MemoryBackupRoutesOptions {
    backups: Pick<AiMemoryBackupService, 'overview' | 'createBackup' | 'restoreBackup'>;
    readActing?: ((context: Context) => ActingPerson | undefined) | undefined;
    isGroup?: boolean | undefined;
}

const BAD_REQUEST = 400;
const FORBIDDEN = 403;
const NOT_FOUND = 404;
const CONFLICT = 409;
const SERVER_ERROR = 500;
const ADMIN_ONLY_MESSAGE = 'Only a group owner or admin can back up or restore shared memory.';
const INVALID_RESTORE_MESSAGE = 'Send source "local" with a fileName, or source "drive" with a fileId.';

function canManageBackups(context: Context, options: MemoryBackupRoutesOptions): boolean {
    if (options.isGroup !== true) {
        return true;
    }

    const acting = options.readActing?.(context);

    return acting?.role === 'owner' || acting?.role === 'admin';
}

function readRestoreRequest(body: unknown): RestoreBackupSource | undefined {
    if (typeof body !== 'object' || body === null) {
        return undefined;
    }

    const source: unknown = Reflect.get(body, 'source');

    if (source === 'local') {
        const fileName: unknown = Reflect.get(body, 'fileName');

        if (typeof fileName !== 'string' || fileName.trim() === '') {
            return undefined;
        }

        return { kind: 'local', fileName: fileName.trim() };
    }

    if (source === 'drive') {
        const fileId: unknown = Reflect.get(body, 'fileId');

        if (typeof fileId !== 'string' || fileId.trim() === '') {
            return undefined;
        }

        return { kind: 'drive', fileId: fileId.trim() };
    }

    return undefined;
}

function readErrorText(error: unknown, fallback: string): string {
    if (error instanceof Error && error.message.trim() !== '') {
        return error.message;
    }

    return fallback;
}

// Owner and group-admin routes for ai-memory backup and restore, behind the session check.
// No bot tool reaches these routes, so only a person can run a backup or restore.
function createMemoryBackupRoutes(options: MemoryBackupRoutesOptions): Hono {
    const routes = new Hono();

    routes.get('/api/memory/backups', async (context) => {
        const includeDrive = context.req.query('includeDrive') === '1';
        const canManage = canManageBackups(context, options);
        const overview = await options.backups.overview({ includeDrive, canManage });

        return context.json(overview);
    });

    routes.post('/api/memory/backups', async (context) => {
        if (!canManageBackups(context, options)) {
            return context.json({ error: ADMIN_ONLY_MESSAGE }, FORBIDDEN);
        }

        try {
            const result = await options.backups.createBackup({ label: 'manual', uploadToDrive: true });

            return context.json(result, 201);
        } catch (error: unknown) {
            if (error instanceof MemoryBackupBusyError) {
                return context.json({ error: error.message }, CONFLICT);
            }

            return context.json({ error: readErrorText(error, 'Could not create the memory backup.') }, SERVER_ERROR);
        }
    });

    routes.post('/api/memory/backups/restore', async (context) => {
        if (!canManageBackups(context, options)) {
            return context.json({ error: ADMIN_ONLY_MESSAGE }, FORBIDDEN);
        }

        let body: unknown;

        try {
            body = await context.req.json();
        } catch {
            body = undefined;
        }

        const source = readRestoreRequest(body);

        if (source === undefined) {
            return context.json({ error: INVALID_RESTORE_MESSAGE }, BAD_REQUEST);
        }

        try {
            const result = await options.backups.restoreBackup(source);

            return context.json(result);
        } catch (error: unknown) {
            if (error instanceof MemoryBackupBusyError) {
                return context.json({ error: error.message }, CONFLICT);
            }

            if (error instanceof MemoryBackupValidationError) {
                return context.json({ error: error.message }, BAD_REQUEST);
            }

            if (error instanceof MemoryBackupNotFoundError) {
                return context.json({ error: error.message }, NOT_FOUND);
            }

            return context.json({ error: readErrorText(error, 'Could not restore the memory backup.') }, SERVER_ERROR);
        }
    });

    return routes;
}

export { createMemoryBackupRoutes };
export type { MemoryBackupRoutesOptions };
