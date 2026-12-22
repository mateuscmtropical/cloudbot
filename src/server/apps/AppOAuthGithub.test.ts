import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AppOAuth } from './AppOAuth.ts';
import type { AppOAuthDeps } from './AppOAuth.ts';
import type { FetchFunction } from './probeAppServer.ts';

const BOT_ID = 'bot-1';
const CARD = 'github-account';
const SITE = 'https://github.com';
const REDIRECT_URI = 'https://bot.example.com/api/apps/oauth/callback';
const TOKEN_URL = 'https://github.com/login/oauth/access_token';
const CLIENT = { clientId: 'fake-client-id', clientSecret: 'fake-client-secret' };
const ISSUER = 'https://github.com/login/oauth';

describe('AppOAuth with the GitHub card', () => {
    let requests: { url: string; form: URLSearchParams }[];
    let tokenAnswer: unknown;
    const connect = vi.fn();
    const store = vi.fn();
    const saveToken = vi.fn<(botId: string, token: string) => Promise<boolean>>();
    const fetchFunction: FetchFunction = (url, init) => {
        requests.push({ url, form: new URLSearchParams(typeof init.body === 'string' ? init.body : '') });

        return Promise.resolve(new Response(JSON.stringify(tokenAnswer), { status: 200, headers: { 'content-type': 'application/json' } }));
    };

    beforeEach(() => {
        requests = [];
        tokenAnswer = { access_token: 'fake-github-token', token_type: 'bearer', scope: 'repo' };
        vi.clearAllMocks();
        saveToken.mockResolvedValue(true);
    });

    function buildOauth(extra: Partial<AppOAuthDeps> = {}): AppOAuth {
        return new AppOAuth({ connectedApps: { connect, dropUnusedSecret: vi.fn() }, tokens: { store }, fetchFunction, github: { client: CLIENT, saveToken }, ...extra });
    }

    async function startGithub(oauth: AppOAuth): Promise<URLSearchParams> {
        const start = await oauth.start(BOT_ID, CARD, SITE, REDIRECT_URI);

        if (start.status !== 'redirect') {
            throw new Error(`Expected a redirect, got ${start.status}`);
        }

        const address = new URL(start.authorizationUrl);

        expect(`${address.origin}${address.pathname}`)
            .toBe('https://github.com/login/oauth/authorize');

        return address.searchParams;
    }

    it('sends the owner to the GitHub page with the client, the scopes and PKCE', async () => {
        const parameters = await startGithub(buildOauth());

        expect(parameters.get('client_id'))
            .toBe(CLIENT.clientId);
        expect(parameters.get('redirect_uri'))
            .toBe(REDIRECT_URI);
        expect(parameters.get('scope'))
            .toBe('repo read:org gist');
        expect(parameters.get('code_challenge_method'))
            .toBe('S256');
        expect([parameters.has('resource'), parameters.has('access_type')])
            .toEqual([false, false]);
        expect(requests)
            .toHaveLength(0);
    });

    it('trades the code for a token and gives it to the bot, with no connected app', async () => {
        const oauth = buildOauth();
        const parameters = await startGithub(oauth);
        const finished = await oauth.finish({ state: parameters.get('state') ?? '', code: 'code-1', error: undefined, issuer: ISSUER });

        expect(finished)
            .toEqual({ outcome: 'connected', botId: BOT_ID, appName: CARD });
        expect(saveToken)
            .toHaveBeenCalledWith(BOT_ID, 'fake-github-token');
        expect(requests.map(request => request.url))
            .toEqual([TOKEN_URL]);
        expect(requests[0]?.form.get('client_secret'))
            .toBe(CLIENT.clientSecret);
        expect(requests[0]?.form.get('code_verifier')?.length)
            .toBeGreaterThan(0);
        expect([connect.mock.calls.length, store.mock.calls.length])
            .toEqual([0, 0]);
    });

    it('uses the state only once', async () => {
        const oauth = buildOauth();
        const parameters = await startGithub(oauth);
        const answer = { state: parameters.get('state') ?? '', code: 'code-1', error: undefined, issuer: undefined };

        await oauth.finish(answer);

        const second = await oauth.finish(answer);

        expect(second.outcome)
            .toBe('failed');
        expect(saveToken)
            .toHaveBeenCalledTimes(1);
    });

    it('saves nothing when the owner refuses, when GitHub refuses the code or when another issuer answers', async () => {
        const oauth = buildOauth();
        const refused = await startGithub(oauth);
        const wrongIssuer = await startGithub(oauth);
        const badCode = await startGithub(oauth);
        const first = await oauth.finish({ state: refused.get('state') ?? '', code: undefined, error: 'access_denied', issuer: undefined });
        const second = await oauth.finish({ state: wrongIssuer.get('state') ?? '', code: 'code-1', error: undefined, issuer: 'https://evil.example' });

        // GitHub answers a bad code with status 200 and an error field.
        tokenAnswer = { error: 'bad_verification_code' };

        const third = await oauth.finish({ state: badCode.get('state') ?? '', code: 'code-2', error: undefined, issuer: undefined });

        expect([first.outcome, second.outcome, third.outcome])
            .toEqual(['failed', 'failed', 'failed']);
        expect(saveToken)
            .not.toHaveBeenCalled();
    });

    it('reports failed when the token could not be kept', async () => {
        const oauth = buildOauth();
        const parameters = await startGithub(oauth);

        saveToken.mockResolvedValue(false);

        const finished = await oauth.finish({ state: parameters.get('state') ?? '', code: 'code-1', error: undefined, issuer: undefined });

        expect(finished.outcome)
            .toBe('failed');
    });

    it('goes through the apex of a hub, with the person name in the state', async () => {
        const oauth = buildOauth({ googleHub: { personName: 'maria', apexOrigin: 'https://example.com' } });
        const parameters = await startGithub(oauth);

        await oauth.finish({ state: parameters.get('state') ?? '', code: 'code-1', error: undefined, issuer: undefined });

        expect(parameters.get('redirect_uri'))
            .toBe('https://example.com/api/apps/oauth/callback');
        expect(parameters.get('state'))
            .toMatch(/^maria\./);
        expect(requests[0]?.form.get('redirect_uri'))
            .toBe('https://example.com/api/apps/oauth/callback');
    });

    it('is unsupported without a client, so the card asks for a token', async () => {
        const start = await buildOauth({ github: undefined })
            .start(BOT_ID, CARD, SITE, REDIRECT_URI);

        expect(start)
            .toEqual({ status: 'unsupported' });
        expect(requests)
            .toHaveLength(0);
    });
});
