import { Hono } from 'hono';
import type { Context } from 'hono';

import type { GithubTokenStatus } from '../../shared/githubToken.ts';
import type { ChatService } from '../chat/ChatService.ts';
import type { BotSecrets } from '../secrets/BotSecrets.ts';
import { GITHUB_SITE, GITHUB_TOKEN_NAME } from './githubRouting.ts';

// These routes sit behind the session check. They say whether a bot has a GitHub token, post the secure form for a
// token made by hand, and forget the token. The sign-in on GitHub runs in AppOAuth. No token goes through these routes.
interface GithubTokenRoutesOptions {
    secrets: Pick<BotSecrets, 'read' | 'remove'>;
    chatService: Pick<ChatService, 'hasBot' | 'requestSecret'>;
}

interface GithubTokenErrorResponse {
    error: string;
}

// Four parts, so the route that removes a connected app, /api/apps/:id, does not take it.
const GITHUB_TOKEN_PATH = '/api/apps/github/token';
const BOT_NOT_FOUND: GithubTokenErrorResponse = { error: 'No bot has this id.' };
const FORM_PURPOSE = 'Paste a GitHub access token for this bot. Create one at https://github.com/settings/personal-access-tokens and pick only the repositories the bot may use. To push and open pull requests it needs read and write access to Contents, Issues and Pull requests.';

function createGithubTokenRoutes(options: GithubTokenRoutesOptions): Hono {
    const { secrets, chatService } = options;
    const routes = new Hono();

    // The id of the bot in the address, or undefined when no bot has it.
    async function readBotId(context: Context): Promise<string | undefined> {
        const botId = context.req.query('bot')
            ?.trim() ?? '';
        const isKnownBot = botId.length > 0 && await chatService.hasBot(botId);

        return isKnownBot ? botId : undefined;
    }

    routes.get(GITHUB_TOKEN_PATH, async (context) => {
        const botId = await readBotId(context);

        if (botId === undefined) {
            return context.json(BOT_NOT_FOUND, 404);
        }

        // A token saved for another site is never sent to GitHub, so it counts as none.
        const status: GithubTokenStatus = { isSaved: secrets.read(botId, GITHUB_TOKEN_NAME)?.site === GITHUB_SITE };

        return context.json(status);
    });

    routes.post(GITHUB_TOKEN_PATH, async (context) => {
        const botId = await readBotId(context);

        if (botId === undefined) {
            return context.json(BOT_NOT_FOUND, 404);
        }

        await chatService.requestSecret(botId, GITHUB_TOKEN_NAME, FORM_PURPOSE, GITHUB_SITE);

        return context.body(null, 204);
    });

    routes.delete(GITHUB_TOKEN_PATH, async (context) => {
        const botId = await readBotId(context);

        if (botId === undefined) {
            return context.json(BOT_NOT_FOUND, 404);
        }

        secrets.remove(botId, GITHUB_TOKEN_NAME);

        return context.body(null, 204);
    });

    return routes;
}

export { createGithubTokenRoutes };
export type { GithubTokenRoutesOptions };
