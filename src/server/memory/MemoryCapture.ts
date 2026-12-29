import { createHash } from 'node:crypto';
import { isAbsolute, relative, resolve } from 'node:path';

import {
    AI_MEMORY_AUTOMATION_ORIGIN,
    readAiMemoryToolName,
    toMemoryLineage,
} from '../../shared/aiMemory.ts';
import { baseProviderOf } from '../providers/providerAccounts.ts';
import type { ProviderAccountId } from '../providers/providerAccounts.ts';
import type { ProviderId } from '../providers/providerIds.ts';
import { AI_MEMORY_WORKSPACE, resolveMemoryBaseUrl } from './MemoryBriefing.ts';
import type { MemoryFetchFunction } from './MemoryBriefing.ts';
import {
    isSensitiveToolInput,
    sanitizeTextForMemory,
    sanitizeToolResultForMemory,
} from './memorySecretFilter.ts';

// Sends sanitized turn lifecycle batches directly from the CloudBot server to ai-memory's
// POST /hook/batch endpoint. Runs strictly on loopback with short bounded timeouts so a memory
// outage never fails or blocks a conversation turn.

const CAPTURE_REQUEST_TIMEOUT_MS = 3_000;
const MAX_PROMPT_CAPTURE_CHARS = 12_000;
const MAX_ASSISTANT_EXCERPT_CHARS = 1_800;
const MAX_TOOL_OUTPUT_CHARS = 1_500;
const MAX_TOOL_EVENTS_PER_TURN = 40;
const MAX_BATCH_ITEMS = 256;
const CLIENT_HEADER_NAME = 'x-ai-memory-client';
const CLIENT_HEADER_VALUE = 'cloudbot';

const PROVIDER_TO_AI_MEMORY_AGENT: Record<ProviderId, string> = {
    claude: 'claude-code',
    chatgpt: 'codex',
    gemini: 'antigravity-cli',
    copilot: 'copilot-cli',
    opencode: 'opencode',
    cursor: 'cursor',
    grok: 'grok',
    qwen: 'qwen-code',
    kimi: 'kimi-code',
    mistral: 'other',
};

// Agents for which upstream ai-memory accepts _ai_memory_assistant excerpts on Stop.
const ASSISTANT_CAPTURE_AGENTS = new Set([
    'claude-code',
    'codex',
    'opencode',
    'omp',
    'pi',
    'antigravity-cli',
    'junie',
]);

// Tool names that operate on a single workspace file and may carry a checkout-relative _ai_memory_file hint.
const FILE_TARGET_TOOLS = new Set([
    'read',
    'edit',
    'write',
    'multiedit',
    'notebookedit',
    'view_file',
    'write_to_file',
    'replace_file_content',
    'multi_replace_file_content',
]);

const FILE_PATH_FIELD_NAMES = ['file_path', 'path', 'TargetFile', 'AbsolutePath', 'notebook_path'] as const;

interface HookBatchItem {
    url: string;
    body: Record<string, unknown>;
}

interface CapturedToolCall {
    toolUseId: string;
    toolName: string;
    input: unknown;
    output: string;
    isError: boolean;
}

interface TurnCaptureRecord {
    projectId: string;
    chatId: string;
    provider: ProviderAccountId;
    sessionId: string;
    workspaceDir: string;
    turnId: string;
    isNewSession: boolean;
    sessionStartSource?: 'startup' | 'resume' | 'clear' | 'compact' | undefined;
    model?: string | undefined;
    prompt?: string | undefined;
    assistantText?: string | undefined;
    toolCalls: readonly CapturedToolCall[];
    isAutomation: boolean;
}

interface CompactionCaptureRecord {
    projectId: string;
    chatId: string;
    provider: ProviderAccountId;
    sessionId: string;
    workspaceDir: string;
    compactionId: string;
    summary?: string | undefined;
}

interface SessionEndCaptureRecord {
    projectId: string;
    chatId: string;
    provider: ProviderAccountId;
    sessionId: string;
    workspaceDir: string;
    endId: string;
    reason: string;
    suppressAutoHandoff?: boolean | undefined;
}

interface SendHookBatchOptions {
    baseUrl: string;
    items: readonly HookBatchItem[];
    timeoutMs?: number | undefined;
    signal?: AbortSignal | undefined;
    fetchFunction?: MemoryFetchFunction | undefined;
}

// An additional account such as "claude--work" runs the same agent as its base provider.
function mapProviderToAiMemoryAgent(provider: ProviderAccountId): string {
    const baseProvider = baseProviderOf(provider) ?? 'claude';

    return PROVIDER_TO_AI_MEMORY_AGENT[baseProvider];
}

// Deterministic 32-char hex key (valid 1..64 ASCII [A-Za-z0-9_-]) for upstream 30-day idempotent deduplication.
function buildIngestKey(parts: readonly string[]): string {
    const joined = parts.join('|');
    const digest = createHash('sha256')
        .update(joined)
        .digest('hex');

    return digest.slice(0, 32);
}

function readRecord(value: unknown): Record<string, unknown> {
    return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

// Extracts a safe workspace-relative file path for ai-memory's [ingest] index_file_paths feature.
// Returns undefined if the tool is not a file tool, points outside the workspace, or touches a sensitive path.
function extractRelativeFilePath(toolName: string, input: unknown, workspaceDir: string): string | undefined {
    const normalizedTool = toolName.trim()
        .toLowerCase();

    if (!FILE_TARGET_TOOLS.has(normalizedTool)) {
        return undefined;
    }

    if (isSensitiveToolInput(toolName, input)) {
        return undefined;
    }

    const record = readRecord(input);
    const rawPath = FILE_PATH_FIELD_NAMES.map(field => record[field])
        .find((value): value is string => typeof value === 'string' && value.trim() !== '');

    if (rawPath === undefined) {
        return undefined;
    }

    const trimmed = rawPath.trim();

    if (trimmed.includes('\0')) {
        return undefined;
    }

    const resolvedWorkspace = resolve(workspaceDir);
    const resolvedTarget = isAbsolute(trimmed) ? resolve(trimmed) : resolve(resolvedWorkspace, trimmed);
    const relPath = relative(resolvedWorkspace, resolvedTarget);

    if (relPath === '' || relPath.startsWith('..') || isAbsolute(relPath)) {
        return undefined;
    }

    const posixPath = relPath.replace(/\\/g, '/');

    if (posixPath.includes('..') || posixPath.length > 512) {
        return undefined;
    }

    return posixPath;
}

interface HookItemQueryOptions {
    event: string;
    agent: string;
    projectId: string;
    sessionId: string;
    ingestKey: string;
    lineage?: string | undefined;
    isAutomation?: boolean | undefined;
    suppressAutoHandoff?: boolean | undefined;
    captureAssistant?: boolean | undefined;
}

function buildHookItemUrl(options: HookItemQueryOptions): string {
    const params = new URLSearchParams({
        event: options.event,
        agent: options.agent,
        workspace: AI_MEMORY_WORKSPACE,
        project: options.projectId,
        session_id: options.sessionId,
        ingest_key: options.ingestKey,
    });

    if (options.lineage !== undefined) {
        params.set('lineage', options.lineage);
    }

    if (options.isAutomation === true) {
        params.set('session_origin', AI_MEMORY_AUTOMATION_ORIGIN);
    }

    if (options.suppressAutoHandoff === true) {
        params.set('auto_handoff', '0');
    }

    if (options.captureAssistant === true) {
        params.set('capture_assistant', '1');
    }

    return `/hook?${params.toString()}`;
}

function buildTurnHookBatch(record: TurnCaptureRecord): HookBatchItem[] {
    const projectId = record.projectId.trim();
    const sessionId = record.sessionId.trim();

    if (projectId === '' || sessionId === '') {
        return [];
    }

    const agent = mapProviderToAiMemoryAgent(record.provider);
    const lineage = toMemoryLineage(record.chatId);
    const items: HookBatchItem[] = [];
    const suppressAutoHandoff = record.isAutomation;

    if (record.isNewSession) {
        const startKey = buildIngestKey(['session-start', projectId, sessionId, record.turnId]);
        const startBody: Record<string, unknown> = {
            session_id: sessionId,
            cwd: record.workspaceDir,
            source: record.sessionStartSource ?? 'startup',
            ...(record.model === undefined || record.model.trim() === '' ? {} : { model: record.model.trim() }),
        };

        items.push({
            url: buildHookItemUrl({
                event: 'session-start',
                agent,
                projectId,
                sessionId,
                ingestKey: startKey,
                lineage,
                isAutomation: record.isAutomation,
                suppressAutoHandoff,
            }),
            body: startBody,
        });
    }

    if (record.prompt !== undefined) {
        const safePrompt = sanitizeTextForMemory(record.prompt, MAX_PROMPT_CAPTURE_CHARS);

        if (!safePrompt.isDropped) {
            const promptKey = buildIngestKey(['user-prompt', projectId, sessionId, record.turnId]);

            items.push({
                url: buildHookItemUrl({
                    event: 'user-prompt-submit',
                    agent,
                    projectId,
                    sessionId,
                    ingestKey: promptKey,
                    lineage,
                    isAutomation: record.isAutomation,
                    suppressAutoHandoff,
                }),
                body: {
                    session_id: sessionId,
                    cwd: record.workspaceDir,
                    prompt: safePrompt.text,
                },
            });
        }
    }

    const boundedTools = record.toolCalls.slice(0, MAX_TOOL_EVENTS_PER_TURN);
    let hasSensitiveToolResult = record.toolCalls.length > MAX_TOOL_EVENTS_PER_TURN;

    boundedTools.forEach((toolCall, index) => {
        // Self-calls to ai-memory are skipped to avoid recursion, without marking the turn sensitive.
        if (readAiMemoryToolName(toolCall.toolName, toolCall.input) !== undefined) {
            return;
        }

        const sanitized = sanitizeToolResultForMemory(
            toolCall.toolName,
            toolCall.input,
            toolCall.output,
            MAX_TOOL_OUTPUT_CHARS,
        );

        if (sanitized === undefined) {
            hasSensitiveToolResult = true;

            return;
        }

        hasSensitiveToolResult ||= sanitized.wasRedacted;
        const toolKey = buildIngestKey(['post-tool', projectId, sessionId, record.turnId, toolCall.toolUseId, String(index)]);
        const relativeFilePath = extractRelativeFilePath(toolCall.toolName, toolCall.input, record.workspaceDir);
        const toolBody: Record<string, unknown> = {
            session_id: sessionId,
            cwd: record.workspaceDir,
            tool_name: toolCall.toolName,
        };

        if (toolCall.isError) {
            const errorText = sanitized.includeOutput ? sanitized.safeOutput : 'Tool execution failed.';

            toolBody.error = errorText;
            toolBody.tool_response = agent === 'gemini-cli' || agent === 'antigravity-cli'
                ? { error: errorText }
                : errorText;
        } else if (sanitized.includeOutput) {
            toolBody.tool_response = sanitized.safeOutput;
        }

        if (relativeFilePath !== undefined) {
            toolBody._ai_memory_file = { version: 1, path: relativeFilePath };
        }

        items.push({
            url: buildHookItemUrl({
                event: toolCall.isError ? 'PostToolUseFailure' : 'post-tool-use',
                agent,
                projectId,
                sessionId,
                ingestKey: toolKey,
                lineage,
                isAutomation: record.isAutomation,
                suppressAutoHandoff,
            }),
            body: toolBody,
        });
    });

    const safeAssistant = record.assistantText === undefined || hasSensitiveToolResult
        ? undefined
        : sanitizeTextForMemory(record.assistantText, MAX_ASSISTANT_EXCERPT_CHARS);
    const hasAssistantExcerpt = safeAssistant !== undefined
        && !safeAssistant.isDropped
        && ASSISTANT_CAPTURE_AGENTS.has(agent);
    const stopKey = buildIngestKey(['stop', projectId, sessionId, record.turnId]);
    const stopBody: Record<string, unknown> = {
        session_id: sessionId,
        cwd: record.workspaceDir,
        ...(hasAssistantExcerpt
            ? { _ai_memory_assistant: { version: 1, excerpt: safeAssistant.text } }
            : {}),
    };

    items.push({
        url: buildHookItemUrl({
            event: 'stop',
            agent,
            projectId,
            sessionId,
            ingestKey: stopKey,
            lineage,
            isAutomation: record.isAutomation,
            suppressAutoHandoff,
            captureAssistant: hasAssistantExcerpt,
        }),
        body: stopBody,
    });

    return items.slice(0, MAX_BATCH_ITEMS);
}

function buildCompactionHookBatch(record: CompactionCaptureRecord): HookBatchItem[] {
    const projectId = record.projectId.trim();
    const sessionId = record.sessionId.trim();

    if (projectId === '' || sessionId === '') {
        return [];
    }

    const agent = mapProviderToAiMemoryAgent(record.provider);
    const lineage = toMemoryLineage(record.chatId);
    const preCompactKey = buildIngestKey(['pre-compact', projectId, sessionId, record.compactionId]);
    const postCompactKey = buildIngestKey(['post-compaction', projectId, sessionId, record.compactionId]);
    const safeSummary = record.summary === undefined
        ? undefined
        : sanitizeTextForMemory(record.summary, MAX_ASSISTANT_EXCERPT_CHARS);

    return [
        {
            url: buildHookItemUrl({
                event: 'pre-compact',
                agent,
                projectId,
                sessionId,
                ingestKey: preCompactKey,
                lineage,
            }),
            body: {
                session_id: sessionId,
                cwd: record.workspaceDir,
            },
        },
        {
            url: buildHookItemUrl({
                event: 'post-compaction',
                agent,
                projectId,
                sessionId,
                ingestKey: postCompactKey,
                lineage,
            }),
            body: {
                session_id: sessionId,
                cwd: record.workspaceDir,
                ...(safeSummary !== undefined && !safeSummary.isDropped ? { summary: safeSummary.text } : {}),
            },
        },
    ];
}

function buildSessionEndHookBatch(record: SessionEndCaptureRecord): HookBatchItem[] {
    const projectId = record.projectId.trim();
    const sessionId = record.sessionId.trim();

    if (projectId === '' || sessionId === '') {
        return [];
    }

    const agent = mapProviderToAiMemoryAgent(record.provider);
    const lineage = toMemoryLineage(record.chatId);
    const endKey = buildIngestKey(['session-end', projectId, sessionId, record.endId]);

    return [
        {
            url: buildHookItemUrl({
                event: 'session-end',
                agent,
                projectId,
                sessionId,
                ingestKey: endKey,
                lineage,
                suppressAutoHandoff: record.suppressAutoHandoff,
            }),
            body: {
                session_id: sessionId,
                cwd: record.workspaceDir,
                reason: record.reason,
            },
        },
    ];
}

function buildBatchSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);

    if (signal === undefined) {
        return timeoutSignal;
    }

    return AbortSignal.any([signal, timeoutSignal]);
}

async function sendHookBatch(options: SendHookBatchOptions): Promise<boolean> {
    if (options.items.length === 0) {
        return true;
    }

    const baseUrl = resolveMemoryBaseUrl(options.baseUrl);

    if (baseUrl === undefined || options.signal?.aborted === true) {
        return false;
    }

    const timeoutMs = options.timeoutMs ?? CAPTURE_REQUEST_TIMEOUT_MS;
    const fetchFunction = options.fetchFunction ?? fetch;
    const payload = options.items.slice(0, MAX_BATCH_ITEMS);
    const body = JSON.stringify(payload);
    const signal = buildBatchSignal(timeoutMs, options.signal);

    try {
        const response = await fetchFunction(`${baseUrl}/hook/batch`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                [CLIENT_HEADER_NAME]: CLIENT_HEADER_VALUE,
            },
            body,
            signal,
        });

        void response.body?.cancel()
            .catch(() => undefined);

        return response.ok;
    } catch {
        // Lifecycle capture is best-effort background telemetry and must never break a turn.
        return false;
    }
}

export {
    CAPTURE_REQUEST_TIMEOUT_MS,
    MAX_ASSISTANT_EXCERPT_CHARS,
    MAX_BATCH_ITEMS,
    MAX_PROMPT_CAPTURE_CHARS,
    MAX_TOOL_EVENTS_PER_TURN,
    MAX_TOOL_OUTPUT_CHARS,
    buildCompactionHookBatch,
    buildIngestKey,
    buildSessionEndHookBatch,
    buildTurnHookBatch,
    extractRelativeFilePath,
    mapProviderToAiMemoryAgent,
    sendHookBatch,
};
export type {
    CapturedToolCall,
    CompactionCaptureRecord,
    HookBatchItem,
    SendHookBatchOptions,
    SessionEndCaptureRecord,
    TurnCaptureRecord,
};
