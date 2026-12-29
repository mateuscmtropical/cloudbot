import { readAiMemoryToolName } from '../../shared/aiMemory.ts';
import { hasSensitiveNumber, maskSensitiveNumbers } from '../sensitive/sensitiveNumbers.ts';

// Server-side secret and sensitivity filter for ai-memory capture and MCP writes.
// Prevents tokens, API keys, credentials, auth headers, private keys, card/CPF/SSN numbers
// and sensitive tool outputs from ever entering long-term memory.

const REDACTED_MARKER = '[REDACTED]';
const SENSITIVE_OUTPUT_OMITTED = '[omitted: sensitive tool output]';
const MAX_SCAN_DEPTH = 12;
const MAX_SCAN_STRING_COUNT = 10_000;

// Tools whose inputs or outputs routinely hold credentials, login tokens, private messages, or secret URLs.
const SENSITIVE_TOOL_PATTERNS: readonly RegExp[] = [
    /(?:^|[_:/-])(?:request_secret|browser_fill_login|bitwarden|passkey|vault|keychain|secret|secrets|password|passwd|credential|credentials|oauth|apikey|api_key|webhook_create|webhook_list)(?:$|[_:/-])/i,
    /(?:^|[_:/-])(?:browser|desktop|email|gmail|whatsapp|telegram|discord)(?:_|-[a-z0-9-]+__)/i,
    /(?:^|[_:/-])(?:token|cookie|auth_status|sign_in|login)(?:$|[_:/-])/i,
];
const APP_CALL_TOOL_PATTERN = /(?:^|[_:/-])app_call$/i;
const HELPER_RUN_TOOL_PATTERN = /(?:^|[_:/-])helper_run$/i;
const SENSITIVE_HELPER_NAMES = new Set(['browsing']);

const SENSITIVE_APP_NAMES = new Set([
    'gmail',
    'google-gmail',
    'email',
    'whatsapp',
    'telegram',
    'discord',
    'bitwarden',
    'vault',
]);

function isSensitiveAppName(appName: string): boolean {
    if (SENSITIVE_APP_NAMES.has(appName)) {
        return true;
    }

    return [...SENSITIVE_APP_NAMES].some(sensitive => appName.startsWith(`${sensitive}-`));
}

// Commands or file paths that read environment variables, secret stores, keys, or auth files.
const SENSITIVE_INPUT_PATTERNS: readonly RegExp[] = [
    /(?:^|[\s"'=/\\])\.env(?:\.[A-Za-z0-9._-]+)?(?:$|[\s"'`])/i,
    /(?:^|[\s"'=/\\])(?:\.netrc|\.npmrc|\.pypirc|\.git-credentials|credentials\.json|auth\.json|vault\.enc|id_rsa|id_ed25519|id_ecdsa)(?:$|[\s"'`])/i,
    /\.(?:pem|key|p12|pfx|jks|kdbx)\b/i,
    /\/proc\/(?:self|\d+)\/environ\b/i,
    /(?:^|[;&|]\s*)(?:printenv|env|export\s+-p)\b/i,
    /\b(?:ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|GEMINI_VOICE_API_KEY|GITHUB_TOKEN|GH_TOKEN|CLOUDBOT_HUB_SECRET|CLOUDBOT_TOOLS_TOKEN|CLOUDBOT_AGY_REVIEW_TOKEN|AWS_SECRET_ACCESS_KEY|DATABASE_URL)\b/,
];

// High-signal secret, credential, token, header, and private key patterns.
const SECRET_PATTERNS: readonly RegExp[] = [
    /-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END\s+[A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    /-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----/g,
    /\bAuthorization\s*:\s*(?:Bearer|Basic|Token|Digest|ApiKey)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    /\b(?:Proxy-Authorization|X-Api-Key|X-Auth-Token|X-Access-Token)\s*:\s*[A-Za-z0-9._~+/=-]{8,}/gi,
    /\b(?:Cookie|Set-Cookie)\s*:\s*[^\r\n]{8,}/gi,
    /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g,
    /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}|(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,})\b/g,
    /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
    /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    /\bAIza[A-Za-z0-9_-]{20,}\b/g,
    /\bya29\.[A-Za-z0-9._-]{20,}\b/g,
    /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    /\bglpat-[A-Za-z0-9_-]{16,}\b/g,
    /\bnpm_[A-Za-z0-9]{20,}\b/g,
    /\bpypi-[A-Za-z0-9_-]{20,}\b/g,
    /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g,
    /\bwhsec_[A-Za-z0-9+/=-]{16,}\b/g,
    /\bhf_[A-Za-z0-9]{20,}\b/g,
    /\b\d{6,}:[A-Za-z0-9_-]{25,}\b/g,
    /\bhttps?:\/\/[^/\s:@]+:[^/\s@]+@[^\s]+/gi,
    /\/api\/webhooks\/[A-Za-z0-9_-]{12,}\b/g,
    /(?:^|[?&])(?:code|token|access_token|refresh_token|api_key|apikey|secret|password|sig|signature)=[A-Za-z0-9._~+/=%-]{10,}/gi,
    /\b(?:api[_-]?key|api[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|password|passwd|webhook[_-]?secret|session[_-]?token|bearer[_-]?token|signing[_-]?secret|database[_-]?url|connection[_-]?string)["']?\s*[:=]\s*(?:"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[^\s,;}{\]"']+)/gi,
];

// Memory write tools that must refuse payloads carrying secrets or sensitive numbers.
const MEMORY_CONTENT_WRITE_TOOLS = new Set([
    'memory_write_page',
    'memory_write_pages_batch',
    'memory_patch_page',
    'memory_handoff_begin',
    'memory_message_send',
]);

// CloudBot prepends a first-line provenance label to messages. Strip it before capture so recaps and profile stay clean.
const PROVENANCE_HEADER_LINE = /^⟦from:[^\n]*⟧\r?\n?/u;

interface SanitizedTextResult {
    text: string;
    wasRedacted: boolean;
    isDropped: boolean;
}

interface SanitizedToolCapture {
    includeOutput: boolean;
    safeOutput: string;
    wasRedacted: boolean;
}

function matchesAnyPattern(text: string, patterns: readonly RegExp[]): boolean {
    return patterns.some((pattern) => {
        pattern.lastIndex = 0;

        return pattern.test(text);
    });
}

function containsSecretOrSensitiveData(text: string): boolean {
    if (text.trim() === '') {
        return false;
    }

    if (hasSensitiveNumber(text)) {
        return true;
    }

    return matchesAnyPattern(text, SECRET_PATTERNS);
}

function isSensitiveToolName(toolName: string): boolean {
    const trimmed = toolName.trim();

    if (trimmed === '') {
        return true;
    }

    return matchesAnyPattern(trimmed, SENSITIVE_TOOL_PATTERNS);
}

interface StringScanResult {
    strings: string[];
    isTruncated: boolean;
}

function readRecord(value: unknown): Record<string, unknown> {
    return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

function readStringField(record: Record<string, unknown>, ...keys: string[]): string | undefined {
    const matched = keys.map(key => record[key])
        .find((value): value is string => typeof value === 'string' && value.trim() !== '');

    return matched?.trim();
}

function collectStringsInto(value: unknown, depth: number, output: string[], state: { isTruncated: boolean }): void {
    if (value === null || value === undefined) {
        return;
    }

    if (depth > MAX_SCAN_DEPTH || output.length >= MAX_SCAN_STRING_COUNT) {
        state.isTruncated = true;

        return;
    }

    if (typeof value === 'string') {
        if (value.trim() !== '') {
            output.push(value);
        }

        return;
    }

    if (Array.isArray(value)) {
        value.forEach((item) => {
            collectStringsInto(item, depth + 1, output, state);
        });

        return;
    }

    if (typeof value === 'object') {
        Object.values(value as Record<string, unknown>)
            .forEach((entry) => {
                collectStringsInto(entry, depth + 1, output, state);
            });
    }
}

function collectStrings(value: unknown): StringScanResult {
    const strings: string[] = [];
    const state = { isTruncated: false };

    collectStringsInto(value, 0, strings, state);

    return { strings, isTruncated: state.isTruncated };
}

function isSensitiveWrappedTool(toolName: string, input: unknown): boolean {
    const record = readRecord(input);

    if (toolName === 'call_mcp_tool') {
        const innerTool = readStringField(record, 'ToolName', 'toolName', 'tool_name', 'Tool');
        const innerServer = readStringField(record, 'ServerName', 'serverName', 'server_name', 'Server');
        const innerArgs = record.Arguments ?? record.arguments;

        if (innerServer !== undefined) {
            const lowerServer = innerServer.toLowerCase();

            if (isSensitiveAppName(lowerServer)) {
                return true;
            }
        }

        if (innerTool !== undefined) {
            if (isSensitiveToolName(innerTool)) {
                return true;
            }

            if (innerServer !== undefined && isSensitiveToolName(`mcp__${innerServer}__${innerTool}`)) {
                return true;
            }

            if (isSensitiveWrappedTool(innerTool, innerArgs)) {
                return true;
            }
        }
    }

    if (APP_CALL_TOOL_PATTERN.test(toolName)) {
        const appName = readStringField(record, 'app', 'appId', 'app_id')
            ?.toLowerCase();
        const appTool = readStringField(record, 'tool', 'toolName', 'tool_name');

        if (appName !== undefined && isSensitiveAppName(appName)) {
            return true;
        }

        if (appTool !== undefined && isSensitiveToolName(appTool)) {
            return true;
        }
    }

    if (HELPER_RUN_TOOL_PATTERN.test(toolName)) {
        const helperName = readStringField(record, 'helper', 'helperName', 'helper_name')
            ?.toLowerCase();

        if (helperName !== undefined && SENSITIVE_HELPER_NAMES.has(helperName)) {
            return true;
        }
    }

    if (toolName === 'Agent' || toolName === 'Task') {
        const subagentType = readStringField(record, 'subagent_type', 'subagentType')
            ?.toLowerCase();

        if (subagentType !== undefined && SENSITIVE_HELPER_NAMES.has(subagentType)) {
            return true;
        }
    }

    return false;
}

function isSensitiveToolInput(toolName: string, input: unknown): boolean {
    if (isSensitiveToolName(toolName) || isSensitiveWrappedTool(toolName, input)) {
        return true;
    }

    const scan = collectStrings(input);

    if (scan.isTruncated) {
        return true;
    }

    return scan.strings.some(value => matchesAnyPattern(value, SENSITIVE_INPUT_PATTERNS) || containsSecretOrSensitiveData(value));
}

function redactSecretPatterns(text: string): { text: string; wasRedacted: boolean } {
    let wasRedacted = false;
    let current = text;

    if (hasSensitiveNumber(current)) {
        current = maskSensitiveNumbers(current);
        wasRedacted = true;
    }

    const redacted = SECRET_PATTERNS.reduce((accumulator, pattern) => {
        pattern.lastIndex = 0;

        return accumulator.replace(pattern, () => {
            wasRedacted = true;

            return REDACTED_MARKER;
        });
    }, current);

    return { text: redacted, wasRedacted };
}

function stripProvenanceHeader(text: string): string {
    return text.replace(PROVENANCE_HEADER_LINE, '')
        .trim();
}

function truncateText(text: string, maxChars: number): string {
    if (text.length <= maxChars) {
        return text;
    }

    return text.slice(0, maxChars);
}

// Sanitizes a user prompt or assistant excerpt before server-side capture.
// Redacts secrets and sensitive numbers, verifies no secret remains, and drops text if only redaction remains.
function sanitizeTextForMemory(rawText: string, maxChars: number): SanitizedTextResult {
    const stripped = stripProvenanceHeader(rawText);

    if (stripped === '') {
        return { text: '', wasRedacted: false, isDropped: true };
    }

    const firstPass = redactSecretPatterns(stripped);

    if (containsSecretOrSensitiveData(firstPass.text)) {
        return { text: '', wasRedacted: true, isDropped: true };
    }

    const trimmed = firstPass.text.trim();

    if (trimmed === '' || trimmed === REDACTED_MARKER) {
        return { text: '', wasRedacted: true, isDropped: true };
    }

    return {
        text: truncateText(trimmed, maxChars),
        wasRedacted: firstPass.wasRedacted,
        isDropped: false,
    };
}

// Filters a completed tool call before sending PostToolUse to ai-memory.
// Returns undefined to skip capturing the tool call altogether (memory server tools or sensitive tools/inputs).
// For non-sensitive tools whose output contains any secret or sensitive number, drops the entire output.
function sanitizeToolResultForMemory(
    toolName: string,
    input: unknown,
    rawOutput: string,
    maxOutputChars = 1_500,
): SanitizedToolCapture | undefined {
    // Never capture ai-memory's own MCP calls, avoiding recursion and noisy self-observations.
    if (readAiMemoryToolName(toolName, input) !== undefined) {
        return undefined;
    }

    if (isSensitiveToolName(toolName) || isSensitiveToolInput(toolName, input)) {
        return undefined;
    }

    if (rawOutput.trim() === '') {
        return { includeOutput: false, safeOutput: '', wasRedacted: false };
    }

    if (containsSecretOrSensitiveData(rawOutput)) {
        return { includeOutput: true, safeOutput: SENSITIVE_OUTPUT_OMITTED, wasRedacted: true };
    }

    const trimmedOutput = rawOutput.trim();

    return {
        includeOutput: true,
        safeOutput: truncateText(trimmedOutput, maxOutputChars),
        wasRedacted: false,
    };
}

// Refuses MCP memory writes, patches, handoffs or messages when their payload contains secrets or sensitive numbers.
function findMemoryWriteSecretRefusal(toolName: string, input: unknown): string | undefined {
    const bareName = readAiMemoryToolName(toolName, input);

    if (bareName === undefined || !MEMORY_CONTENT_WRITE_TOOLS.has(bareName)) {
        return undefined;
    }

    const scan = collectStrings(input);

    if (scan.isTruncated) {
        return 'This memory update is too large or deeply nested to scan for secrets, so it was not saved. Split it into a smaller update.';
    }

    const hasSecret = scan.strings.some(containsSecretOrSensitiveData);

    if (!hasSecret) {
        return undefined;
    }

    return 'This memory update appears to contain a secret, token, key, or sensitive number, so it was not saved. Remove the sensitive value and use request_secret for the vault instead.';
}

export {
    REDACTED_MARKER,
    SENSITIVE_OUTPUT_OMITTED,
    containsSecretOrSensitiveData,
    findMemoryWriteSecretRefusal,
    isSensitiveToolInput,
    isSensitiveToolName,
    sanitizeTextForMemory,
    sanitizeToolResultForMemory,
    stripProvenanceHeader,
};
export type { SanitizedTextResult, SanitizedToolCapture };
