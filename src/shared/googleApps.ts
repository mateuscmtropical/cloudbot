// The Google apps that connect through Google's own remote MCP servers. They are fixed: the sign-in
// endpoints are known in advance, since the Workspace servers do not publish working discovery, and the admin brings
// a Google Cloud OAuth client once, for the whole server. Each app has its own card and asks only for its own scopes.
// Shared by the server, which signs in, and the app catalog.

interface GoogleApp {
    serverName: string;
    displayName: string;
    description: string;
    url: string;
    scopes: string[];
}

// Where the admin learns to set the Google client up. The panel links here when the server has none.
const GOOGLE_GUIDE_URL = 'https://github.com/mateuscmtropical/cloudbot/blob/main/docs/GOOGLE.md';
const GOOGLE_SCOPE_BASE = 'https://www.googleapis.com/auth/';

function googleScopes(names: string[]): string[] {
    return names.map(name => `${GOOGLE_SCOPE_BASE}${name}`);
}

const GOOGLE_APPS: GoogleApp[] = [
    {
        serverName: 'google-gmail',
        displayName: 'Gmail',
        description: 'Search, read, and draft your email.',
        url: 'https://gmailmcp.googleapis.com/mcp/v1',
        scopes: googleScopes(['gmail.readonly', 'gmail.compose']),
    },
    {
        serverName: 'google-calendar',
        displayName: 'Google Calendar',
        description: 'Check your schedule and manage events.',
        url: 'https://calendarmcp.googleapis.com/mcp/v1',
        scopes: googleScopes(['calendar.calendarlist.readonly', 'calendar.events.freebusy', 'calendar.events.readonly', 'calendar.events']),
    },
    {
        serverName: 'google-drive',
        displayName: 'Google Drive',
        description: 'Search and read files in your Drive.',
        url: 'https://drivemcp.googleapis.com/mcp/v1',
        scopes: googleScopes(['drive.readonly', 'drive.file']),
    },
    {
        serverName: 'google-docs',
        displayName: 'Google Docs',
        description: 'Read and edit your Google documents.',
        url: 'https://docsmcp.googleapis.com/mcp/v1',
        scopes: googleScopes(['drive.readonly', 'drive.file', 'documents.readonly', 'documents']),
    },
    {
        serverName: 'google-sheets',
        displayName: 'Google Sheets',
        description: 'Read and edit your spreadsheets.',
        url: 'https://sheetsmcp.googleapis.com/mcp/v1',
        scopes: googleScopes(['drive.readonly', 'drive.file', 'spreadsheets.readonly', 'spreadsheets']),
    },
    {
        serverName: 'google-colab',
        displayName: 'Google Colab',
        description: 'Run Python on Colab machines.',
        url: 'https://colaboratory.googleapis.com/mcp',
        scopes: googleScopes(['colaboratory']),
    },
];

// Both the address and the app identity must match, so a custom app that only borrows a name is not treated as Google.
// Extra accounts of a Google app keep the exact official URL and either set catalogName or start with "<serverName>-".
function findGoogleApp(serverName: string, url: string, catalogName?: string | null): GoogleApp | undefined {
    return GOOGLE_APPS.find((app) => {
        if (app.url !== url) {
            return false;
        }

        if (serverName === app.serverName || catalogName === app.serverName) {
            return true;
        }

        return serverName.startsWith(`${app.serverName}-`);
    });
}

function findGoogleAppByBaseName(serverName: string): GoogleApp | undefined {
    return GOOGLE_APPS.find(app => app.serverName === serverName);
}

export { GOOGLE_APPS, GOOGLE_GUIDE_URL, findGoogleApp, findGoogleAppByBaseName };
export type { GoogleApp };
