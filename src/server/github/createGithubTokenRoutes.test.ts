import { describe, expect, it, vi } from 'vitest';

import type { BotSecret } from '../secrets/BotSecrets.ts';
import { createGithubTokenRoutes } from './createGithubTokenRoutes.ts';

const PATH = '/api/apps/github/token';
const FAKE_TOKEN = 'fake-github-token';

interface Harness {
    routes: ReturnType<typeof createGithubTokenRoutes>;
    saved: Map<string, BotSecret>;
    requestSecret: ReturnType<typeof vi.fn>;
}

function setup(): Harness {
    const saved = new Map<string, BotSecret>();
    const requestSecret = vi.fn(() => Promise.resolve({ site: 'https://github.com' }));
    const routes = createGithubTokenRoutes({
        secrets: {
            read: (botId, name) => saved.get(`${botId}/${name}`),
            remove: (botId, name) => {
                saved.delete(`${botId}/${name}`);
            },
        },
        chatService: { hasBot: botId => Promise.resolve(botId.startsWith('bot-')), requestSecret },
    });

    return { routes, saved, requestSecret };
}

describe('GitHub token routes', () => {
    it('says whether this bot has a token, without the token', async () => {
        const { routes, saved } = setup();

        saved.set('bot-1/GITHUB_TOKEN', { site: 'https://github.com', value: FAKE_TOKEN });

        const response = await routes.request(`${PATH}?bot=bot-1`);
        const text = await response.text();
        const otherBot = await routes.request(`${PATH}?bot=bot-2`);

        expect(JSON.parse(text))
            .toEqual({ isSaved: true });
        expect(text)
            .not.toContain(FAKE_TOKEN);
        expect(await otherBot.json())
            .toEqual({ isSaved: false });
    });

    it('counts a token saved for another site as none', async () => {
        const { routes, saved } = setup();

        saved.set('bot-1/GITHUB_TOKEN', { site: 'https://example.com', value: FAKE_TOKEN });

        const response = await routes.request(`${PATH}?bot=bot-1`);

        expect(await response.json())
            .toEqual({ isSaved: false });
    });

    it('asks for the token with a secure form for the GitHub site', async () => {
        const { routes, requestSecret } = setup();
        const response = await routes.request(`${PATH}?bot=bot-1`, { method: 'POST' });

        expect(response.status)
            .toBe(204);
        expect(requestSecret)
            .toHaveBeenCalledWith('bot-1', 'GITHUB_TOKEN', expect.stringContaining('https://github.com/settings/personal-access-tokens'), 'https://github.com');
    });

    it('forgets the token of this bot only', async () => {
        const { routes, saved } = setup();
        const secret: BotSecret = { site: 'https://github.com', value: FAKE_TOKEN };

        saved.set('bot-1/GITHUB_TOKEN', secret);
        saved.set('bot-2/GITHUB_TOKEN', secret);

        const response = await routes.request(`${PATH}?bot=bot-1`, { method: 'DELETE' });

        expect(response.status)
            .toBe(204);
        expect([...saved.keys()])
            .toEqual(['bot-2/GITHUB_TOKEN']);
    });

    it('refuses a missing or unknown bot', async () => {
        const { routes, requestSecret } = setup();
        const responses = await Promise.all([
            routes.request(PATH),
            routes.request(`${PATH}?bot=nobody`),
            routes.request(`${PATH}?bot=nobody`, { method: 'POST' }),
            routes.request(`${PATH}?bot=nobody`, { method: 'DELETE' }),
        ]);

        expect(responses.map(response => response.status))
            .toEqual([404, 404, 404, 404]);
        expect(requestSecret)
            .not.toHaveBeenCalled();
    });
});
