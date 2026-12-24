import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { encodeProjectPath } from '../bots/claudeProjectFolder.ts';
import { readSubagentDiskMeta } from './readSubagentMeta.ts';

const tempDirs: string[] = [];

function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'subagent-meta-test-'));

    tempDirs.push(dir);

    return dir;
}

afterEach(() => {
    tempDirs.splice(0)
        .forEach((dir) => {
            rmSync(dir, { recursive: true, force: true });
        });
});

describe('readSubagentDiskMeta', () => {
    it('reads model and explicit effort from agent meta.json and prefers resolved transcript model over an alias', () => {
        const configDir = makeTempDir();
        const workspaceDir = '/tmp/workspace-one';
        const sessionId = 'session-123';
        const taskId = 'a165e68e62f01913d';
        const subagentsDir = join(configDir, 'projects', encodeProjectPath(workspaceDir), sessionId, 'subagents');

        mkdirSync(subagentsDir, { recursive: true });
        writeFileSync(join(subagentsDir, `agent-${taskId}.meta.json`), JSON.stringify({
            agentType: 'general-purpose',
            model: 'sonnet',
            effort: 'high',
        }));
        writeFileSync(join(subagentsDir, `agent-${taskId}.jsonl`), [
            JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }),
            JSON.stringify({ type: 'assistant', message: { model: 'claude-sonnet-5-6', content: [] } }),
            JSON.stringify({ type: 'assistant', message: { model: '<synthetic>', content: [] } }),
        ].join('\n'));

        expect(readSubagentDiskMeta(configDir, workspaceDir, sessionId, taskId))
            .toEqual({ model: 'claude-sonnet-5-6', effort: 'high' });
    });

    it('keeps inherit on fork metadata instead of replacing it with an old transcript model', () => {
        const configDir = makeTempDir();
        const workspaceDir = '/tmp/workspace-fork';
        const sessionId = 'session-fork';
        const taskId = 'afork123';
        const subagentsDir = join(configDir, 'projects', encodeProjectPath(workspaceDir), sessionId, 'subagents');

        mkdirSync(subagentsDir, { recursive: true });
        writeFileSync(join(subagentsDir, `agent-${taskId}.meta.json`), JSON.stringify({
            agentType: 'fork',
            isFork: true,
            model: 'inherit',
        }));
        writeFileSync(join(subagentsDir, `agent-${taskId}.jsonl`), JSON.stringify({
            type: 'assistant',
            message: { model: 'claude-opus-5-6', content: [] },
        }));

        expect(readSubagentDiskMeta(configDir, workspaceDir, sessionId, taskId))
            .toEqual({ model: 'inherit', effort: undefined });
    });

    it('returns undefined when configDir is unset, files are missing, or ids are unsafe', () => {
        const configDir = makeTempDir();

        expect(readSubagentDiskMeta(undefined, '/tmp/work', 'sess-1', 'a1'))
            .toBeUndefined();
        expect(readSubagentDiskMeta(configDir, '/tmp/work', 'sess-1', 'missing'))
            .toBeUndefined();
        expect(readSubagentDiskMeta(configDir, '/tmp/work', '../escape', 'a1'))
            .toBeUndefined();
        expect(readSubagentDiskMeta(configDir, '/tmp/work', 'sess-1', '../escape'))
            .toBeUndefined();
    });
});
