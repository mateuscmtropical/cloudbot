// The Google Cloud OAuth client of the server. The admin sets it once in the install .env. The hub reads it and
// gives it to each instance it starts, and a server that runs on its own reads it directly. It never goes to the
// bot, since the sign-in and the token exchange both run in the server process.

interface OAuthClientEnv {
    clientId: string;
    clientSecret: string;
}

type GoogleClientEnv = OAuthClientEnv;

const GOOGLE_CLIENT_ID_ENV = 'CLOUDBOT_GOOGLE_CLIENT_ID';
const GOOGLE_CLIENT_SECRET_ENV = 'CLOUDBOT_GOOGLE_CLIENT_SECRET';

// Returns undefined when neither line is set. A half set client stops the start with a clear error.
function readClientEnv(env: Record<string, string | undefined>, idName: string, secretName: string): OAuthClientEnv | undefined {
    const clientId = (env[idName] ?? '').trim();
    const clientSecret = (env[secretName] ?? '').trim();

    if (clientId === '' && clientSecret === '') {
        return undefined;
    }

    if (clientId === '' || clientSecret === '') {
        throw new Error(`${idName} and ${secretName} go together. Set both or neither.`);
    }

    return { clientId, clientSecret };
}

function readGoogleClientEnv(env: Record<string, string | undefined>): GoogleClientEnv | undefined {
    return readClientEnv(env, GOOGLE_CLIENT_ID_ENV, GOOGLE_CLIENT_SECRET_ENV);
}

export { GOOGLE_CLIENT_ID_ENV, GOOGLE_CLIENT_SECRET_ENV, readClientEnv, readGoogleClientEnv };
export type { GoogleClientEnv, OAuthClientEnv };
