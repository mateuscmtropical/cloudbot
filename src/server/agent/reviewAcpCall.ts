import type { ToolCall } from './AgentRunner.ts';

interface AcpToolCall {
    toolCallId?: string;
    title?: string;
    kind?: string | null;
    name?: string;
    status?: string;
    rawInput?: unknown;
    locations?: { path?: string }[];
    content?: unknown;
}

// The input fields that hold the text a file edit writes, not a path or a command.
const EDIT_TEXT_FIELDS = new Set(['content', 'text', 'new_string', 'old_string', 'newText', 'oldText', 'new_str', 'old_str']);

function readRecord(value: unknown): Record<string, unknown> {
    return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

function readString(record: Record<string, unknown>, ...names: string[]): string | undefined {
    const found = names.map(name => record[name])
        .find(value => typeof value === 'string');

    return typeof found === 'string' ? found : undefined;
}

// The text a question shows, such as Kimi's "Requesting approval to Running: <command>". Some agents put the command
// only there. A diff gives its path, not its text.
function readContentText(toolCall: AcpToolCall): string | undefined {
    const items = Array.isArray(toolCall.content) ? toolCall.content as unknown[] : [];
    const texts = items.map((item) => {
        const record = readRecord(item);
        const inner = readRecord(record.content);

        return record.type === 'diff' ? readString(record, 'path') : readString(inner, 'text');
    })
        .filter(text => text !== undefined);

    return texts.length === 0 ? undefined : texts.join('\n');
}

// The ACP tool kind decides which CloudBot rule reviews the call, so the command floor checks commands and paths
// the same way as for Claude. A kind the engine does not know is reviewed under its own name, with all it shows.
function toReviewedCall(toolCall: AcpToolCall): ToolCall {
    const input = readRecord(toolCall.rawInput);
    const path = toolCall.locations?.[0]?.path ?? readString(input, 'path', 'file_path', 'filePath', 'filepath', 'absolute_path', 'abs_path', 'file');
    const title = toolCall.title ?? '';
    const shown = readContentText(toolCall);

    switch (toolCall.kind) {
        case 'execute':
            return { toolName: 'Bash', input: { command: readString(input, 'command', 'cmd', 'script') ?? shown ?? title } };
        case 'edit':
            return { toolName: 'Write', input: { ...input, file_path: path ?? shown ?? '' } };
        case 'delete':
            return { toolName: 'Bash', input: { command: `rm -- ${path ?? shown ?? title}` } };
        case 'move':
            return { toolName: 'Bash', input: { command: `mv -- ${shown ?? title}` } };
        case 'read':
            return { toolName: 'Read', input: { file_path: path ?? shown ?? title } };
        case 'search':
            return { toolName: 'Grep', input: { pattern: readString(input, 'pattern', 'query') ?? shown ?? title, ...(path === undefined ? {} : { path }) } };
        case 'fetch':
            return { toolName: 'WebFetch', input: { url: readString(input, 'url') ?? shown ?? title } };
        default:
            return { toolName: `acp__${toolCall.name ?? 'other'}`, input: { title, input, ...(shown === undefined ? {} : { shown }) } };
    }
}

function escapeForPattern(text: string): string {
    return text.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// This is a floor, not a parser. A path the command builds at run time gets past it, and the review still sees it.
function namesProtectedFolder(toolCall: AcpToolCall, protectedFolders: string[]): boolean {
    // The text a file edit writes is left out, so a README line or a .gitignore entry that names a folder is reviewed.
    const rawInput = readRecord(toolCall.rawInput);
    const kept = Object.entries(rawInput)
        .filter(([name]) => !EDIT_TEXT_FIELDS.has(name));
    const input = Object.fromEntries(kept);
    const named = { title: toolCall.title, locations: toolCall.locations, input, shown: readContentText(toolCall) };
    const text = JSON.stringify(named)
        .replaceAll('\\\\', '/')
        // Escaped line breaks and tabs in the JSON text separate words as spaces do.
        .replaceAll(/\\[nrt]/g, ' ')
        .toLowerCase();

    return protectedFolders.some((folder) => {
        const name = folder.toLowerCase();

        if (name.startsWith('/')) {
            return text.includes(name);
        }

        // A bare name matches unless a word character, a dot or a dash touches it, so `>.gemini/a` and `cd .gemini;` match.
        const pattern = new RegExp(`(?<![\\w.-])${escapeForPattern(name)}(?![\\w-])`);

        return pattern.test(text);
    });
}

export { namesProtectedFolder, readRecord, readString, toReviewedCall };
export type { AcpToolCall };
