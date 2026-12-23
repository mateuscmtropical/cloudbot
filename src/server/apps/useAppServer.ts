import { openAppSession } from './probeAppServer.ts';
import type { AppSession, FetchFunction } from './probeAppServer.ts';
import { pinnedFetch } from './pinnedFetch.ts';

interface AppServerTool {
    name: string;
    description: string;
    inputSchema: unknown;
}

interface AppCallResult {
    content: unknown[];
    isError: boolean;
}

// Colab ends a call after 10 minutes, and the app proxy waits 11 minutes for an answer.
const CALL_TIMEOUT_MS = 11 * 60 * 1000;
const MAX_REPLY_BYTES = 8 * 1024 * 1024;
const CALL_LIMITS = { timeoutMs: CALL_TIMEOUT_MS, maxReplyBytes: MAX_REPLY_BYTES };
const LIST_LIMITS = { timeoutMs: 30 * 1000, maxReplyBytes: MAX_REPLY_BYTES };
const MAX_TOOL_PAGES = 20;
// A longer text would fill the context of the model.
const MAX_TEXT_LENGTH = 100_000;
const PROXY_HOST = '127.0.0.1';

// The address is the one of the app proxy, which adds the token and checks the real address.
const fetchFromProxy: FetchFunction = (address, init) => {
    const url = new URL(address);

    return pinnedFetch(url, init, [PROXY_HOST], CALL_TIMEOUT_MS);
};

function readRecord(value: unknown): Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

// ponytail: a new session for each use, so a server that keeps state in its session loses it between two calls.
async function openSession(address: string): Promise<AppSession> {
    const session = await openAppSession(address, undefined, fetchFromProxy);

    if (session.kind !== 'open') {
        throw new Error('The app did not answer.');
    }

    return session;
}

function readTool(value: unknown): AppServerTool[] {
    const { name, description, inputSchema } = readRecord(value);

    return typeof name === 'string' ? [{ name, description: typeof description === 'string' ? description : '', inputSchema }] : [];
}

// Reads one page of tools and the pages after it.
async function readToolPages(session: AppSession, cursor: string | undefined, pagesLeft: number): Promise<AppServerTool[]> {
    const reply = await session.request('tools/list', cursor === undefined ? {} : { cursor }, LIST_LIMITS);
    const { tools, nextCursor } = readRecord(reply?.result);

    if (!Array.isArray(tools)) {
        throw new Error('The app did not list its tools.');
    }

    const pageTools = tools.flatMap(readTool);

    if (typeof nextCursor !== 'string' || nextCursor === '' || pagesLeft <= 1) {
        return pageTools;
    }

    const laterTools = await readToolPages(session, nextCursor, pagesLeft - 1);

    return [...pageTools, ...laterTools];
}

async function listServerTools(address: string): Promise<AppServerTool[]> {
    const session = await openSession(address);

    return readToolPages(session, undefined, MAX_TOOL_PAGES);
}

function capText(part: unknown): unknown {
    const { type, text } = readRecord(part);

    if (type !== 'text' || typeof text !== 'string' || text.length <= MAX_TEXT_LENGTH) {
        return part;
    }

    return { type: 'text', text: `${text.slice(0, MAX_TEXT_LENGTH)}\n[The answer was cut here. Ask for a smaller part.]` };
}

async function callServerTool(address: string, toolName: string, input: Record<string, unknown>): Promise<AppCallResult> {
    const session = await openSession(address);
    const reply = await session.request('tools/call', { name: toolName, arguments: input }, CALL_LIMITS);
    const result = readRecord(reply?.result);

    if (Array.isArray(result.content)) {
        return { content: result.content.map(capText), isError: result.isError === true };
    }

    const { message } = readRecord(reply?.error);
    const text = typeof message === 'string' ? message : 'The app gave no answer to this call.';

    return { content: [capText({ type: 'text', text })], isError: true };
}

export { callServerTool, listServerTools };
export type { AppCallResult, AppServerTool };
