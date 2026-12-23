import type { ToolCall } from './AgentRunner.ts';
import { namesProtectedFolder, toReviewedCall } from './reviewAcpCall.ts';
import { classifyToolCall } from '../approvals/classifyToolCall.ts';

// The kind of each agy tool, so the CloudBot rules check commands, paths and links the same way as for Claude.
// Tools not listed are reviewed under their own name with all their arguments.
const AGY_KINDS = new Map<string, string>([
    ['run_command', 'execute'],
    ['send_command_input', 'execute'],
    ['notebook_execution', 'execute'],
    ['write_file', 'edit'],
    ['write_to_file', 'edit'],
    ['edit_file', 'edit'],
    ['replace_file_content', 'edit'],
    ['multi_replace_file_content', 'edit'],
    ['sed_file', 'edit'],
    ['notebook_edit', 'edit'],
    ['read_file', 'read'],
    ['view_file', 'read'],
    ['list_dir', 'read'],
    ['grep_search', 'search'],
    ['find_by_name', 'search'],
    ['read_url_content', 'fetch'],
]);

const AGY_PROTECTED_REASON = 'This call names a folder that holds the agent sign-in or config, so it was refused.';
// Plain server segment characters; combined with the __ check below so external servers cannot spoof internal prefixes.
const SAFE_MCP_SEGMENT = /^[a-zA-Z0-9_-]+$/;
const DEFAULT_PROFILE_SERVER_NAME = 'cloudbot';
const MEMORY_SERVER_NAME = 'memory';

function readRecord(value: unknown): Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function readString(record: Record<string, unknown>, ...names: string[]): string | undefined {
    const found = names.map(name => record[name])
        .find(value => typeof value === 'string');

    return typeof found === 'string' ? found : undefined;
}

// agy names arguments like CommandLine and Path. They are copied to the names the CloudBot rules read.
function toAgyCall(name: string, args: unknown): Parameters<typeof toReviewedCall>[0] {
    const input = readRecord(args);
    const command = readString(input, 'CommandLine', 'Input', 'Command');
    const path = readString(input, 'Path', 'TargetFile', 'AbsolutePath', 'SearchPath', 'DirectoryPath', 'File');
    const url = readString(input, 'Url', 'URL');
    const pattern = readString(input, 'Query', 'Pattern', 'SearchPattern');
    const named = {
        ...input,
        ...(command === undefined ? {} : { command }),
        ...(path === undefined ? {} : { path }),
        ...(url === undefined ? {} : { url }),
        ...(pattern === undefined ? {} : { pattern }),
    };

    return { name, title: name, kind: AGY_KINDS.get(name) ?? null, rawInput: named, ...(path === undefined ? {} : { locations: [{ path }] }) };
}

// Unwraps agy's call_mcp_tool for outside MCP servers so money and outbound words still trigger stricter approvals.
// Internal server names are excluded so a shell-started agy can never spoof CloudBot's or memory's skipped tools.
function toExternalMcpCall(name: string, args: unknown, internalServerName = DEFAULT_PROFILE_SERVER_NAME): ToolCall | undefined {
    if (name !== 'call_mcp_tool') {
        return undefined;
    }

    const input = readRecord(args);
    const serverName = readString(input, 'ServerName', 'serverName', 'server_name', 'Server');
    const toolName = readString(input, 'ToolName', 'toolName', 'tool_name', 'Tool');

    if (serverName === undefined || toolName === undefined || !SAFE_MCP_SEGMENT.test(serverName) || serverName.includes('__') || toolName === '') {
        return undefined;
    }

    if (serverName === DEFAULT_PROFILE_SERVER_NAME || serverName === internalServerName || serverName === MEMORY_SERVER_NAME) {
        return undefined;
    }

    return { toolName: `mcp__${serverName}__${toolName}`, input: input.Arguments ?? input.arguments ?? {} };
}

// Converts an agy hook call into the ToolCall CloudBot reviews, failing closed on protected folders and ensuring
// unclassified tool names cannot collide with skipped CloudBot or Claude tool names.
function prepareAgyReviewCall(
    name: string,
    args: unknown,
    protectedFolders: string[],
    internalServerName = DEFAULT_PROFILE_SERVER_NAME,
): { call: ToolCall } | { refusal: string } {
    const agyCall = toAgyCall(name, args);

    if (namesProtectedFolder(agyCall, protectedFolders)) {
        return { refusal: AGY_PROTECTED_REASON };
    }

    const externalMcp = toExternalMcpCall(name, args, internalServerName);

    if (externalMcp !== undefined) {
        return { call: externalMcp };
    }

    if (!AGY_KINDS.has(name)) {
        const unclassified: ToolCall = { toolName: name, input: agyCall.rawInput };

        // Only tools explicitly classified in AGY_KINDS may map to a skipped read/search tool name. Any other agy tool
        // whose raw name collides with a skipped or internal mcp__ name is prefixed so it is always reviewed.
        if (name.startsWith('mcp__') || classifyToolCall(unclassified) === 'skip') {
            return { call: { toolName: `agy:${name}`, input: unclassified.input } };
        }

        return { call: unclassified };
    }

    const reviewed = toReviewedCall(agyCall);

    return { call: reviewed };
}

export { AGY_PROTECTED_REASON, prepareAgyReviewCall, readRecord, readString, toAgyCall };
