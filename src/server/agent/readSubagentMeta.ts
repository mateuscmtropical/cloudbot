import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { join } from 'node:path';

import { encodeProjectPath } from '../bots/claudeProjectFolder.ts';

interface SubagentDiskMeta {
    model?: string | undefined;
    effort?: string | undefined;
}

const SAFE_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;
const TRANSCRIPT_TAIL_BYTES = 65_536;

function readNonEmptyString(value: unknown): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }

    const trimmed = value.trim();

    return trimmed === '' || trimmed.startsWith('<') ? undefined : trimmed;
}

function readTranscriptTail(filePath: string): string | undefined {
    let descriptor: number | undefined;

    try {
        descriptor = openSync(filePath, 'r');
        const stats = fstatSync(descriptor);
        const length = Math.min(stats.size, TRANSCRIPT_TAIL_BYTES);

        if (length <= 0) {
            return undefined;
        }

        const startOffset = stats.size - length;
        const buffer = Buffer.allocUnsafe(length);
        const bytesRead = readSync(descriptor, buffer, 0, length, startOffset);

        return buffer.subarray(0, bytesRead)
            .toString('utf8');
    } catch {
        // Missing or unreadable transcript (for example in agent-user mode where bot owns the folder).
        return undefined;
    } finally {
        if (descriptor !== undefined) {
            try {
                closeSync(descriptor);
            } catch {
                // Ignore close failures on a read-only descriptor.
            }
        }
    }
}

function readLastAssistantModel(transcriptPath: string): string | undefined {
    const tail = readTranscriptTail(transcriptPath);

    if (tail === undefined) {
        return undefined;
    }

    const lines = tail.split('\n')
        .reverse();

    const matched = lines.find((line) => {
        if (line.trim() === '') {
            return false;
        }

        try {
            const parsed = JSON.parse(line) as { type?: unknown; message?: { model?: unknown } | undefined };

            return parsed.type === 'assistant' && readNonEmptyString(parsed.message?.model) !== undefined;
        } catch {
            return false;
        }
    });

    if (matched === undefined) {
        return undefined;
    }

    const parsed = JSON.parse(matched) as { message?: { model?: unknown } | undefined };

    return readNonEmptyString(parsed.message?.model);
}

// Best-effort reader for Claude Code's persisted subagent metadata on disk (local mode where the server owns CLAUDE_CONFIG_DIR).
// Returns undefined when the files do not exist or are not readable by this process.
function readSubagentDiskMeta(
    claudeConfigDir: string | undefined,
    workspaceDir: string,
    sessionId: string | undefined,
    taskId: string,
): SubagentDiskMeta | undefined {
    if (claudeConfigDir === undefined || sessionId === undefined) {
        return undefined;
    }

    if (!SAFE_ID_PATTERN.test(sessionId) || !SAFE_ID_PATTERN.test(taskId)) {
        return undefined;
    }

    const projectFolder = encodeProjectPath(workspaceDir);
    const subagentsDir = join(claudeConfigDir, 'projects', projectFolder, sessionId, 'subagents');
    const metaPath = join(subagentsDir, `agent-${taskId}.meta.json`);
    const transcriptPath = join(subagentsDir, `agent-${taskId}.jsonl`);

    let model: string | undefined;
    let effort: string | undefined;

    try {
        const raw = readFileSync(metaPath, 'utf8');
        const parsed = JSON.parse(raw) as Record<string, unknown>;

        model = readNonEmptyString(parsed.model);
        effort = readNonEmptyString(parsed.effort);
    } catch {
        // The metadata file may not exist yet or may belong to another Linux user.
    }

    // Prefer the real assistant model from the transcript when meta.json carries an alias or omits the model.
    // Keep 'inherit' untouched so forks still follow the main model on resume.
    if (model !== 'inherit' && (model === undefined || !model.startsWith('claude-'))) {
        const transcriptModel = readLastAssistantModel(transcriptPath);

        if (transcriptModel !== undefined) {
            model = transcriptModel;
        }
    }

    if (model === undefined && effort === undefined) {
        return undefined;
    }

    return { model, effort };
}

export { readSubagentDiskMeta };
export type { SubagentDiskMeta };
