import type { OAuthEndpoints } from './oauthDiscovery.ts';

// GitHub signs in at fixed addresses, with the OAuth app of the server (see githubClientEnv.ts). The scopes are the
// ones the official gh CLI asks for, since the bot works with git and gh.
const GITHUB_ENDPOINTS: OAuthEndpoints = {
    issuer: 'https://github.com/login/oauth',
    authorizationEndpoint: 'https://github.com/login/oauth/authorize',
    tokenEndpoint: 'https://github.com/login/oauth/access_token',
    // GitHub offers no registration, so the field stays empty and is never used.
    registrationEndpoint: '',
    scopes: ['repo', 'read:org', 'gist'],
};

export { GITHUB_ENDPOINTS };
