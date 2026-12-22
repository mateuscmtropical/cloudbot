import { readClientEnv } from './googleClientEnv.ts';
import type { OAuthClientEnv } from './googleClientEnv.ts';

// The GitHub OAuth app of the server. It takes the same way as the Google client: the admin sets it once in the install
// .env, the hub gives it to each instance, and the bot never sees it.

const GITHUB_CLIENT_ID_ENV = 'CLOUDBOT_GITHUB_CLIENT_ID';
const GITHUB_CLIENT_SECRET_ENV = 'CLOUDBOT_GITHUB_CLIENT_SECRET';

function readGithubClientEnv(env: Record<string, string | undefined>): OAuthClientEnv | undefined {
    return readClientEnv(env, GITHUB_CLIENT_ID_ENV, GITHUB_CLIENT_SECRET_ENV);
}

export { GITHUB_CLIENT_ID_ENV, GITHUB_CLIENT_SECRET_ENV, readGithubClientEnv };
