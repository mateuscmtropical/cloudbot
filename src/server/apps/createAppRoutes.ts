import { Hono } from 'hono';

import { normalizeAccountLabel } from '../../shared/connectedApps.ts';
import type { AppSignInStart, ConnectedAppSummary } from '../../shared/connectedApps.ts';
import type { ChatMessage } from '../../shared/chatTypes.ts';
import { BotDeletingError } from '../bots/BotDeletingError.ts';
import type { ChatService } from '../chat/ChatService.ts';
import { parseAppUrl } from './appAddress.ts';
import type { AppOAuth } from './AppOAuth.ts';
import type { ConnectedApps } from './ConnectedApps.ts';

interface AppErrorResponse {
    error: string;
}

// These routes sit behind the session check so only the owner can inspect or change connected apps.
interface AppRoutesOptions {
    connectedApps: Pick<ConnectedApps, 'list' | 'remove'> & Partial<Pick<ConnectedApps, 'renameAccount'>>;
    chatService?: Pick<ChatService, 'sendMessage'> | undefined;
    // The sign-in through the server's own page, and the address the server sends the owner back to.
    signIn?: AppSignInOptions | undefined;
}

interface AppSignInOptions {
    oauth: Pick<AppOAuth, 'start'>;
    redirectUri: string;
    hasBot: (botId: string) => Promise<boolean>;
}

const APP_NOT_FOUND: AppErrorResponse = { error: 'No connected server has this id.' };
const BOT_NOT_FOUND: AppErrorResponse = { error: 'No bot has this id.' };
const BOT_DELETING: AppErrorResponse = { error: 'This bot is being deleted.' };
const INVALID_CONNECTION: AppErrorResponse = { error: 'Send a valid app name and a full http or https address without a token.' };
const APP_NAME_PATTERN = /^[a-z][a-z0-9-]{1,30}$/;

interface AppConnectionRequest {
    botId: string;
    name: string;
    url: string;
    catalogName?: string | undefined;
    accountLabel?: string | undefined;
}

function readConnectionRequest(requestBody: unknown): AppConnectionRequest | undefined {
    if (typeof requestBody !== 'object' || requestBody === null) {
        return undefined;
    }

    const botIdValue: unknown = Reflect.get(requestBody, 'botId');
    const nameValue: unknown = Reflect.get(requestBody, 'name');
    const urlValue: unknown = Reflect.get(requestBody, 'url');
    const catalogNameValue: unknown = Reflect.get(requestBody, 'catalogName');
    const accountLabelValue: unknown = Reflect.get(requestBody, 'accountLabel');

    if (typeof botIdValue !== 'string' || typeof nameValue !== 'string' || typeof urlValue !== 'string') {
        return undefined;
    }

    if (catalogNameValue !== undefined && typeof catalogNameValue !== 'string') {
        return undefined;
    }

    if (accountLabelValue !== undefined && typeof accountLabelValue !== 'string') {
        return undefined;
    }

    const botId = botIdValue.trim();
    const name = nameValue.trim();
    const url = urlValue.trim();
    const catalogName = typeof catalogNameValue === 'string' && catalogNameValue.trim().length > 0 ? catalogNameValue.trim() : undefined;
    const accountLabel = normalizeAccountLabel(accountLabelValue);

    if (botId.length === 0 || !APP_NAME_PATTERN.test(name)) {
        return undefined;
    }

    if (catalogName !== undefined && !APP_NAME_PATTERN.test(catalogName)) {
        return undefined;
    }

    try {
        const parsedUrl = parseAppUrl(url);

        return {
            botId,
            name,
            url: parsedUrl.href,
            ...(catalogName === undefined ? {} : { catalogName }),
            ...(accountLabel === undefined ? {} : { accountLabel }),
        };
    } catch {
        return undefined;
    }
}

function createConnectionMessage(request: AppConnectionRequest): string {
    const labelPart = request.accountLabel === undefined ? '' : ` (account "${request.accountLabel}")`;
    const catalogPart = request.catalogName === undefined ? '' : ` with catalogName "${request.catalogName}"`;
    const accountArgPart = request.accountLabel === undefined ? '' : ` and accountLabel "${request.accountLabel}"`;

    return `Please connect the app named "${request.name}"${labelPart} at ${request.url} with app_connect${catalogPart}${accountArgPart}, following its approval and sign-in flow.`;
}

function createAppRoutes(options: AppRoutesOptions): Hono {
    const routes = new Hono();
    const chatService = options.chatService;

    routes.get('/api/apps', async (context) => {
        const apps: ConnectedAppSummary[] = await options.connectedApps.list();

        return context.json(apps);
    });

    const signIn = options.signIn;

    if (signIn !== undefined) {
        routes.post('/api/apps/oauth/start', async (context) => {
            let requestBody: unknown;

            try {
                requestBody = await context.req.json();
            } catch {
                requestBody = undefined;
            }

            const request = readConnectionRequest(requestBody);

            if (request === undefined) {
                return context.json(INVALID_CONNECTION, 400);
            }

            const isKnownBot = await signIn.hasBot(request.botId);

            if (!isKnownBot) {
                return context.json(BOT_NOT_FOUND, 404);
            }

            const account = request.catalogName === undefined && request.accountLabel === undefined
                ? undefined
                : { catalogName: request.catalogName, accountLabel: request.accountLabel };
            const start: AppSignInStart = await signIn.oauth.start(request.botId, request.name, request.url, signIn.redirectUri, account);

            return context.json(start);
        });
    }

    if (chatService !== undefined) {
        routes.post('/api/apps/connect', async (context) => {
            let requestBody: unknown;

            try {
                requestBody = await context.req.json();
            } catch {
                requestBody = undefined;
            }

            const request = readConnectionRequest(requestBody);

            if (request === undefined) {
                return context.json(INVALID_CONNECTION, 400);
            }

            const messageText = createConnectionMessage(request);
            let message: ChatMessage | undefined;

            try {
                message = await chatService.sendMessage(request.botId, messageText);
            } catch (error: unknown) {
                if (error instanceof BotDeletingError) {
                    return context.json(BOT_DELETING, 409);
                }

                throw error;
            }

            if (message === undefined) {
                return context.json(BOT_NOT_FOUND, 404);
            }

            return context.json(message, 201);
        });
    }

    routes.patch('/api/apps/:id', async (context) => {
        if (options.connectedApps.renameAccount === undefined) {
            return context.json(APP_NOT_FOUND, 404);
        }

        let requestBody: unknown;

        try {
            requestBody = await context.req.json();
        } catch {
            requestBody = undefined;
        }

        if (typeof requestBody !== 'object' || requestBody === null || !Object.hasOwn(requestBody, 'accountLabel')) {
            return context.json({ error: 'Send a JSON body with accountLabel.' }, 400);
        }

        const rawLabel: unknown = Reflect.get(requestBody, 'accountLabel');

        if (rawLabel !== null && typeof rawLabel !== 'string') {
            return context.json({ error: 'accountLabel must be a string or null.' }, 400);
        }

        const appId = context.req.param('id');
        const updated = await options.connectedApps.renameAccount(appId, rawLabel === null ? undefined : rawLabel);

        if (updated === undefined) {
            return context.json(APP_NOT_FOUND, 404);
        }

        return context.json(updated);
    });

    routes.delete('/api/apps/:id', async (context) => {
        const appId = context.req.param('id');
        const isRemoved = await options.connectedApps.remove(appId);

        if (!isRemoved) {
            return context.json(APP_NOT_FOUND, 404);
        }

        return context.body(null, 204);
    });

    return routes;
}

export { createAppRoutes };
export type { AppRoutesOptions, AppSignInOptions };
