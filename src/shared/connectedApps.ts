// The state of a remote MCP server the owner connected by URL.
// connected: the server answered and its tools are available to the bot.
// needs_token: the server refused without a token. The bot asks the owner for one.
// failed: the server could not be reached or did not speak MCP.
const CONNECTED_APP_STATUSES = ['connected', 'needs_token', 'failed'] as const;

type ConnectedAppStatus = (typeof CONNECTED_APP_STATUSES)[number];

interface ConnectedAppSummary {
    id: string;
    name: string;
    url: string;
    status: ConnectedAppStatus;
    toolCount: number;
    // The base catalog app name (such as "google-colab") when this connection is an account of a catalog app.
    catalogName?: string | undefined;
    // The account label chosen by the owner (such as "Personal" or "Work").
    accountLabel?: string | undefined;
    // A short reason for a failed or waiting server. It never holds a token or an address of this machine.
    problem?: string | undefined;
}

// Where the app sends the owner back after the sign-in page of a connected server. The hub lets this one path through
// without a session, since the browser comes back from another site and drops its strict cookie.
const APP_OAUTH_CALLBACK_PATH = '/api/apps/oauth/callback';

// The answer to starting a sign-in from the Connect apps panel.
// redirect: open the address, the server's own sign-in page.
// unsupported: the server has no sign-in page for apps, so the bot asks for a token in the chat instead.
// google_not_configured: a Google app, and the admin has not set the Google client of this server yet.
// failed: the sign-in could not start.
type AppSignInStart
    = | { status: 'redirect'; authorizationUrl: string }
        | { status: 'unsupported' }
        | { status: 'google_not_configured' }
        | { status: 'failed'; problem: string };

const MAX_APP_NAME_LENGTH = 31;
const MAX_ACCOUNT_LABEL_LENGTH = 40;

function normalizeAccountLabel(raw: string | undefined | null): string | undefined {
    if (typeof raw !== 'string') {
        return undefined;
    }

    const cleaned = raw
        .replace(/[\r\n\t\0]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, MAX_ACCOUNT_LABEL_LENGTH)
        .trim();

    return cleaned.length === 0 ? undefined : cleaned;
}

function slugifyAppLabel(label: string): string {
    return label
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
}

function joinAppName(baseName: string, suffix: string): string {
    const cleanBase = baseName.replace(/-+$/g, '');
    const cleanSuffix = suffix.replace(/^-+|-+$/g, '');

    if (cleanSuffix.length === 0) {
        return cleanBase.slice(0, MAX_APP_NAME_LENGTH)
            .replace(/-+$/g, '');
    }

    const combined = `${cleanBase}-${cleanSuffix}`;

    if (combined.length <= MAX_APP_NAME_LENGTH) {
        return combined;
    }

    const maxSuffixLength = Math.max(2, MAX_APP_NAME_LENGTH - cleanBase.length - 1);

    if (cleanBase.length + 1 + 2 <= MAX_APP_NAME_LENGTH) {
        const clippedSuffix = cleanSuffix.slice(0, maxSuffixLength)
            .replace(/-+$/g, '');

        if (clippedSuffix.length > 0) {
            return `${cleanBase}-${clippedSuffix}`;
        }
    }

    const shortSuffix = cleanSuffix.slice(0, 8)
        .replace(/-+$/g, '');
    const maxBaseLength = Math.max(2, MAX_APP_NAME_LENGTH - shortSuffix.length - 1);
    const clippedBase = cleanBase.slice(0, maxBaseLength)
        .replace(/-+$/g, '');

    return `${clippedBase}-${shortSuffix}`;
}

// Derives a unique MCP server name for an additional account of a catalog or custom app.
function buildAccountAppName(baseName: string, accountLabel: string | undefined, existingNames: readonly string[]): string {
    const taken = new Set(existingNames);
    const labelSlug = accountLabel === undefined ? '' : slugifyAppLabel(accountLabel);

    if (labelSlug.length > 0) {
        const direct = joinAppName(baseName, labelSlug);

        if (!taken.has(direct)) {
            return direct;
        }
    }

    const stem = labelSlug.length > 0 ? joinAppName(baseName, labelSlug) : baseName;
    const candidateNumbers = Array.from({ length: 98 }, (_unused, index) => index + 2);
    const available = candidateNumbers
        .map((number) => {
            const suffix = String(number);
            const maxStemLength = Math.max(2, MAX_APP_NAME_LENGTH - suffix.length - 1);
            const clippedStem = stem.slice(0, maxStemLength)
                .replace(/-+$/g, '');

            return `${clippedStem}-${suffix}`;
        })
        .find(candidate => !taken.has(candidate));

    if (available !== undefined) {
        return available;
    }

    const fallbackSuffix = String(Date.now() % 10000);

    return joinAppName(baseName, fallbackSuffix);
}

export { APP_OAUTH_CALLBACK_PATH, CONNECTED_APP_STATUSES, MAX_ACCOUNT_LABEL_LENGTH, buildAccountAppName, normalizeAccountLabel };
export type { AppSignInStart, ConnectedAppStatus, ConnectedAppSummary };
