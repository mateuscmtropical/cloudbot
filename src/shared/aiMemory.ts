// The long-term memory of the bots, ai-memory. The image installs its binary. The server runs it on loopback, and the hub
// gives the switch to each instance it starts, so one setting covers every person on the server.

const AI_MEMORY_ENV = 'CLOUDBOT_AI_MEMORY';
// Passed to the agy wrapper on turns when the memory server is listening (read-only proxy for helper turns).
const AI_MEMORY_URL_ENV = 'CLOUDBOT_AI_MEMORY_URL';
// Tells any native CLI hooks that CloudBot owns lifecycle capture so events are not captured twice.
const AI_MEMORY_CAPTURE_OWNER_ENV = 'AI_MEMORY_CAPTURE_OWNER';
const AI_MEMORY_CAPTURE_OWNER_VALUE = 'cloudbot';
// Isolates automatic handoffs per conversation or thread across restarts and provider switches.
const AI_MEMORY_LINEAGE_ENV = 'AI_MEMORY_LINEAGE';
// Marks automated turns (routines, webhooks, check-ins) so personal profile harvesting skips their prompts.
const AI_MEMORY_SESSION_ORIGIN_ENV = 'AI_MEMORY_SESSION_ORIGIN';
const AI_MEMORY_AUTOMATION_ORIGIN = 'automation';
// The name of the memory server in each turn's MCP config, so its tools are named mcp__memory__<tool>.
const AI_MEMORY_SERVER_NAME = 'memory';
const AI_MEMORY_TOOL_PREFIX = `mcp__${AI_MEMORY_SERVER_NAME}__`;
// Read-only memory tools safe for subagents and helpers to search existing context before non-trivial work.
const AI_MEMORY_READ_ONLY_TOOLS = [
    'memory_query',
    'memory_read_page',
    'memory_briefing',
    'memory_recent',
    'memory_handoff_list',
    'memory_read_session_observations',
] as const;
const AI_MEMORY_READ_ONLY_FULL_NAMES: readonly string[] = AI_MEMORY_READ_ONLY_TOOLS.map(
    tool => `${AI_MEMORY_TOOL_PREFIX}${tool}`,
);
// Memory tools that mutate state or send outbound actions and stay reserved for the main bot rather than subagents or helpers.
const AI_MEMORY_HELPER_DISALLOWED_TOOLS = [
    'memory_write_page',
    'memory_write_pages_batch',
    'memory_patch_page',
    'memory_delete_page',
    'memory_restore_page',
    'memory_handoff_begin',
    'memory_handoff_accept',
    'memory_feedback',
    'memory_auto_improve',
    'memory_message_send',
    'memory_forget_sweep',
] as const;
const AI_MEMORY_HELPER_DISALLOWED_FULL_NAMES: readonly string[] = AI_MEMORY_HELPER_DISALLOWED_TOOLS.map(
    tool => `${AI_MEMORY_TOOL_PREFIX}${tool}`,
);
// Only these eleven everyday deterministic memory tools run without a card.
const AI_MEMORY_AUTO_ALLOWED_TOOLS = [
    'memory_query',
    'memory_read_page',
    'memory_write_page',
    'memory_patch_page',
    'memory_briefing',
    'memory_recent',
    'memory_feedback',
    'memory_handoff_begin',
    'memory_handoff_list',
    'memory_handoff_accept',
    'memory_read_session_observations',
] as const;
const AI_MEMORY_AUTO_ALLOWED_FULL_NAMES: readonly string[] = AI_MEMORY_AUTO_ALLOWED_TOOLS.map(
    tool => `${AI_MEMORY_TOOL_PREFIX}${tool}`,
);
// Tools that mutate memory pages, used to reset the periodic memory reminder counter.
const AI_MEMORY_WRITE_TOOLS = new Set([
    'memory_write_page',
    'memory_write_pages_batch',
    'memory_patch_page',
    'memory_delete_page',
]);
// Tools whose target page path is checked for protected _rules/ and profile/ edits.
const AI_MEMORY_PAGE_MUTATION_TOOLS = new Set([
    'memory_write_page',
    'memory_write_pages_batch',
    'memory_patch_page',
    'memory_delete_page',
    'memory_restore_page',
]);
const VALID_MEMORY_LINEAGE_CHAR = /[^A-Za-z0-9._:-]/g;
const MAX_MEMORY_LINEAGE_LENGTH = 128;
const VALID_MEMORY_TOOL_NAME = /^[a-z0-9_]+$/i;
const ACP_MEMORY_PREFIXES = [
    `${AI_MEMORY_SERVER_NAME}/`,
    `${AI_MEMORY_SERVER_NAME}:`,
    `${AI_MEMORY_SERVER_NAME}__`,
    `${AI_MEMORY_SERVER_NAME}-`,
    `mcp_${AI_MEMORY_SERVER_NAME}_`,
];
const ACP_MEMORY_UNDERSCORE_PREFIX = `${AI_MEMORY_SERVER_NAME}_${AI_MEMORY_SERVER_NAME}_`;

function readRecord(value: unknown): Record<string, unknown> {
    return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

function readStringField(record: Record<string, unknown>, ...names: string[]): string | undefined {
    const found = names.map(name => record[name])
        .find(value => typeof value === 'string');

    return typeof found === 'string' ? found : undefined;
}

// Disallow double underscores and punctuation so a tool name cannot spoof another server segment.
function isValidMemoryToolName(name: string): boolean {
    return VALID_MEMORY_TOOL_NAME.test(name) && !name.includes('__');
}

function toAiMemoryToolFullName(bareName: string): string | undefined {
    return isValidMemoryToolName(bareName) ? `${AI_MEMORY_TOOL_PREFIX}${bareName}` : undefined;
}

// Extracts the bare tool name when a call explicitly targets the memory MCP server across Claude/Codex, agy, or ACP.
// Unscoped names and calls to any other server return undefined so they can never skip review.
function readAiMemoryToolName(toolName: string, input?: unknown): string | undefined {
    if (toolName.startsWith(AI_MEMORY_TOOL_PREFIX)) {
        const bareName = toolName.slice(AI_MEMORY_TOOL_PREFIX.length);

        return isValidMemoryToolName(bareName) ? bareName : undefined;
    }

    if (toolName === 'call_mcp_tool') {
        const record = readRecord(input);
        const serverName = readStringField(record, 'ServerName', 'serverName', 'server_name', 'Server');

        if (serverName !== AI_MEMORY_SERVER_NAME) {
            return undefined;
        }

        const bareName = readStringField(record, 'ToolName', 'toolName', 'tool_name', 'Tool');

        return bareName !== undefined && isValidMemoryToolName(bareName) ? bareName : undefined;
    }

    if (toolName.startsWith(ACP_MEMORY_UNDERSCORE_PREFIX)) {
        const bareName = toolName.slice(`${AI_MEMORY_SERVER_NAME}_`.length);

        return isValidMemoryToolName(bareName) ? bareName : undefined;
    }

    const prefix = ACP_MEMORY_PREFIXES.find(candidate => toolName.startsWith(candidate));

    if (prefix === undefined) {
        return undefined;
    }

    const bareName = toolName.slice(prefix.length);

    return isValidMemoryToolName(bareName) ? bareName : undefined;
}

// Normalizes a verified memory-server tool call to mcp__memory__<tool> so classifyToolCall applies the same
// auto-allowed skip list on agy and ACP providers as on Claude and Codex.
function normalizeAiMemoryToolCall(toolName: string, input: unknown): { toolName: string; input: unknown } | undefined {
    const bareName = readAiMemoryToolName(toolName, input);

    if (bareName === undefined) {
        return undefined;
    }

    const fullName = toAiMemoryToolFullName(bareName);

    if (fullName === undefined) {
        return undefined;
    }

    if (toolName === 'call_mcp_tool') {
        const record = readRecord(input);

        return { toolName: fullName, input: record.Arguments ?? record.arguments ?? {} };
    }

    return { toolName: fullName, input };
}

function isAiMemoryWriteToolCall(toolName: string, input?: unknown): boolean {
    const bareName = readAiMemoryToolName(toolName, input);

    return bareName !== undefined && AI_MEMORY_WRITE_TOOLS.has(bareName);
}

interface ProtectedMemoryMutation {
    isProtected: boolean;
    kind?: 'rules' | 'profile' | 'global' | undefined;
    tool?: string | undefined;
    path?: string | undefined;
}

function unwrapMemoryToolInput(toolName: string, input: unknown): Record<string, unknown> {
    const record = readRecord(input);

    if (toolName === 'call_mcp_tool') {
        return readRecord(record.Arguments ?? record.arguments);
    }

    return record;
}

function normalizeMemoryPagePath(rawPath: string): string {
    const slashed = rawPath.trim()
        .replace(/\\/g, '/')
        .replace(/\/+/g, '/');

    return slashed.replace(/^(?:\.\/|\/)+/, '');
}

function readNonEmptyStringFields(record: Record<string, unknown>, ...keys: string[]): string[] {
    return keys
        .map(key => record[key])
        .filter((value): value is string => typeof value === 'string' && value.trim() !== '')
        .map(value => value.trim());
}

function inspectProtectedPath(bareName: string, rawPath: string): ProtectedMemoryMutation | undefined {
    const normalizedPath = normalizeMemoryPagePath(rawPath);

    if (normalizedPath === '') {
        return undefined;
    }

    const segments = normalizedPath.split('/')
        .map(segment => segment.toLowerCase());

    if (segments.includes('..') || segments[0] === '_rules' || segments.includes('_rules')) {
        return { isProtected: true, kind: 'rules', tool: bareName, path: normalizedPath };
    }

    if (segments[0] === 'profile' || segments.includes('_do_not_record.md')) {
        return { isProtected: true, kind: 'profile', tool: bareName, path: normalizedPath };
    }

    return undefined;
}

function inspectProtectedTarget(
    bareName: string,
    target: Record<string, unknown>,
): ProtectedMemoryMutation | undefined {
    const rawScope = readNonEmptyStringFields(target, 'scope')[0];
    const normalizedScope = rawScope?.toLowerCase();
    const rawProject = readNonEmptyStringFields(target, 'project')[0];
    const normalizedProject = rawProject?.toLowerCase();
    const candidatePaths = readNonEmptyStringFields(target, 'path', 'page_path', 'page');
    const firstPath = candidatePaths[0] === undefined ? undefined : normalizeMemoryPagePath(candidatePaths[0]);

    if (normalizedScope === 'profile') {
        return { isProtected: true, kind: 'profile', tool: bareName, path: firstPath };
    }

    if (normalizedScope === 'global' || normalizedProject === '_global') {
        return { isProtected: true, kind: 'global', tool: bareName, path: firstPath };
    }

    const protectedPathMatch = candidatePaths
        .map(candidate => inspectProtectedPath(bareName, candidate))
        .find((result): result is ProtectedMemoryMutation => result !== undefined);

    return protectedPathMatch;
}

// Checks whether a memory MCP call modifies a protected _rules/, profile/, or _global page (or uses path traversal).
// Changes to _rules/, owner profile, and global pages require explicit owner approval instead of auto-running.
function inspectProtectedMemoryMutation(toolName: string, input?: unknown): ProtectedMemoryMutation {
    const bareName = readAiMemoryToolName(toolName, input);

    if (bareName === undefined || !AI_MEMORY_PAGE_MUTATION_TOOLS.has(bareName)) {
        return { isProtected: false };
    }

    const args = unwrapMemoryToolInput(toolName, input);
    const direct = inspectProtectedTarget(bareName, args);

    if (direct !== undefined) {
        return direct;
    }

    if (Array.isArray(args.pages)) {
        const protectedPage = args.pages
            .map((item) => {
                const pageRecord = readRecord(item);

                return inspectProtectedTarget(bareName, pageRecord);
            })
            .find((result): result is ProtectedMemoryMutation => result !== undefined);

        if (protectedPage !== undefined) {
            return protectedPage;
        }
    }

    return { isProtected: false };
}

// Formats a CloudBot chat or thread id as a valid ai-memory lineage token (1..128 chars of [A-Za-z0-9._:-]).
function toMemoryLineage(chatId: string): string | undefined {
    const cleaned = chatId.trim()
        .replace(VALID_MEMORY_LINEAGE_CHAR, '_')
        .slice(0, MAX_MEMORY_LINEAGE_LENGTH);

    return cleaned === '' ? undefined : cleaned;
}

// Memory is on unless the variable says off. An empty value counts as on, like the image default.
function readAiMemoryEnabled(env: Record<string, string | undefined>): boolean {
    const value = (env[AI_MEMORY_ENV] ?? '').trim();

    if (value === '' || value === 'on') {
        return true;
    }

    if (value === 'off') {
        return false;
    }

    throw new Error(`${AI_MEMORY_ENV} must be on or off.`);
}

export {
    AI_MEMORY_AUTO_ALLOWED_FULL_NAMES,
    AI_MEMORY_AUTO_ALLOWED_TOOLS,
    AI_MEMORY_AUTOMATION_ORIGIN,
    AI_MEMORY_CAPTURE_OWNER_ENV,
    AI_MEMORY_CAPTURE_OWNER_VALUE,
    AI_MEMORY_ENV,
    AI_MEMORY_HELPER_DISALLOWED_FULL_NAMES,
    AI_MEMORY_HELPER_DISALLOWED_TOOLS,
    AI_MEMORY_LINEAGE_ENV,
    AI_MEMORY_READ_ONLY_FULL_NAMES,
    AI_MEMORY_READ_ONLY_TOOLS,
    AI_MEMORY_SERVER_NAME,
    AI_MEMORY_SESSION_ORIGIN_ENV,
    AI_MEMORY_TOOL_PREFIX,
    AI_MEMORY_URL_ENV,
    inspectProtectedMemoryMutation,
    isAiMemoryWriteToolCall,
    normalizeAiMemoryToolCall,
    readAiMemoryEnabled,
    readAiMemoryToolName,
    toAiMemoryToolFullName,
    toMemoryLineage,
};
export type { ProtectedMemoryMutation };
