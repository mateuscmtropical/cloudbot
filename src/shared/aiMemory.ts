// The long-term memory of the bots, ai-memory. The image installs its binary. The server runs it on loopback, and the hub
// gives the switch to each instance it starts, so one setting covers every person on the server.

const AI_MEMORY_ENV = 'CLOUDBOT_AI_MEMORY';
// Passed to the agy wrapper on non-helper turns when the memory server is listening.
const AI_MEMORY_URL_ENV = 'CLOUDBOT_AI_MEMORY_URL';
// The name of the memory server in each turn's MCP config, so its tools are named mcp__memory__<tool>.
const AI_MEMORY_SERVER_NAME = 'memory';
const AI_MEMORY_TOOL_PREFIX = `mcp__${AI_MEMORY_SERVER_NAME}__`;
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
    'memory_patch_page',
    'memory_delete_page',
]);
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
    AI_MEMORY_ENV,
    AI_MEMORY_SERVER_NAME,
    AI_MEMORY_TOOL_PREFIX,
    AI_MEMORY_URL_ENV,
    isAiMemoryWriteToolCall,
    normalizeAiMemoryToolCall,
    readAiMemoryEnabled,
    readAiMemoryToolName,
    toAiMemoryToolFullName,
};
