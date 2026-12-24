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

// The ACP tool kind decides which CloudBot rule classifies the call, the same way as for Claude.
// A kind the engine does not know is classified under its own name, with all it shows.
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

export { readRecord, readString, toReviewedCall };
export type { AcpToolCall };
