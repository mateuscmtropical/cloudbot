import { describe, expect, it } from 'vitest';

import {
    MemoryReminderTracker,
    MemoryWriteAttemptTracker,
    PERIODIC_MEMORY_REMINDER,
    POST_COMPACT_MEMORY_REMINDER,
    isCompactionCommand,
    isNewConversationCommand,
    isSessionResetCommand,
    replacePromptReminder,
} from './MemoryReminder.ts';

describe('MemoryReminderTracker', () => {
    it('fires once at turn N without a write and does not repeat on following turns', () => {
        const tracker = new MemoryReminderTracker({ writeReminderAfterTurns: 3 });

        expect(tracker.nextReminder('bot-1', true))
            .toBeUndefined();
        expect(tracker.nextReminder('bot-1', true))
            .toBeUndefined();
        expect(tracker.nextReminder('bot-1', true))
            .toBe(PERIODIC_MEMORY_REMINDER);
        expect(tracker.nextReminder('bot-1', true))
            .toBeUndefined();
        expect(tracker.nextReminder('bot-1', true))
            .toBeUndefined();
    });

    it('does not fire when a memory write happened before turn N', () => {
        const tracker = new MemoryReminderTracker({ writeReminderAfterTurns: 3 });

        expect(tracker.nextReminder('bot-1', true))
            .toBeUndefined();
        expect(tracker.nextReminder('bot-1', true))
            .toBeUndefined();
        expect(tracker.recordToolCall('bot-1', 'mcp__memory__memory_write_page', {}))
            .toBe(true);
        expect(tracker.nextReminder('bot-1', true))
            .toBeUndefined();
        expect(tracker.nextReminder('bot-1', true))
            .toBeUndefined();
        expect(tracker.nextReminder('bot-1', true))
            .toBe(PERIODIC_MEMORY_REMINDER);
    });

    it('detects memory writes from agy call_mcp_tool and ACP formats, but ignores reads and other servers', () => {
        const tracker = new MemoryReminderTracker({ writeReminderAfterTurns: 2 });

        expect(tracker.nextReminder('bot-agy', true))
            .toBeUndefined();
        expect(tracker.recordToolCall('bot-agy', 'call_mcp_tool', { ServerName: 'memory', ToolName: 'memory_query', Arguments: {} }))
            .toBe(false);
        expect(tracker.recordToolCall('bot-agy', 'call_mcp_tool', { ServerName: 'other', ToolName: 'memory_write_page', Arguments: {} }))
            .toBe(false);
        expect(tracker.recordToolCall('bot-agy', 'call_mcp_tool', { ServerName: 'memory', ToolName: 'memory_write_page', Arguments: {} }))
            .toBe(true);
        expect(tracker.nextReminder('bot-agy', true))
            .toBeUndefined();
        expect(tracker.nextReminder('bot-agy', true))
            .toBe(PERIODIC_MEMORY_REMINDER);

        expect(tracker.recordToolCall('bot-acp', 'memory/memory_patch_page', {}))
            .toBe(true);
        expect(tracker.recordToolCall('bot-acp', 'memory:memory_delete_page', {}))
            .toBe(true);
        expect(tracker.recordToolCall('bot-acp', 'mcp_memory_memory_write_page', {}))
            .toBe(true);
        expect(tracker.recordToolCall('bot-acp', 'memory-memory_patch_page', {}))
            .toBe(true);
        expect(tracker.recordToolCall('bot-acp', 'memory_memory_write_page', {}))
            .toBe(true);
        expect(tracker.recordToolCall('bot-acp', 'memory_write_page', {}))
            .toBe(false);
    });

    it('fires once after compaction or restart and resets the periodic counter', () => {
        const tracker = new MemoryReminderTracker({ writeReminderAfterTurns: 2 });

        expect(tracker.nextReminder('bot-1', true))
            .toBeUndefined();
        tracker.recordCompactionOrRestart('bot-1');
        expect(tracker.nextReminder('bot-1', true))
            .toBe(POST_COMPACT_MEMORY_REMINDER);
        expect(tracker.nextReminder('bot-1', true))
            .toBeUndefined();
        expect(tracker.nextReminder('bot-1', true))
            .toBe(PERIODIC_MEMORY_REMINDER);
    });

    it('never fires when ai-memory is not connected', () => {
        const tracker = new MemoryReminderTracker({ writeReminderAfterTurns: 1 });

        tracker.recordCompactionOrRestart('bot-1');
        expect(tracker.nextReminder('bot-1', false))
            .toBeUndefined();
        expect(tracker.nextReminder('bot-1', false))
            .toBeUndefined();
    });

    it('isolates state per conversation key and resets on clear', () => {
        const tracker = new MemoryReminderTracker({ writeReminderAfterTurns: 2 });

        expect(tracker.nextReminder('bot-a', true))
            .toBeUndefined();
        expect(tracker.nextReminder('bot-b', true))
            .toBeUndefined();
        expect(tracker.nextReminder('bot-a', true))
            .toBe(PERIODIC_MEMORY_REMINDER);
        expect(tracker.recordToolCall('bot-b', 'mcp__memory__memory_write_page', {}))
            .toBe(true);
        expect(tracker.nextReminder('bot-b', true))
            .toBeUndefined();

        tracker.clear('bot-a');
        expect(tracker.nextReminder('bot-a', true))
            .toBeUndefined();
        expect(tracker.nextReminder('bot-a', true))
            .toBe(PERIODIC_MEMORY_REMINDER);
    });
});

describe('ChatService memory reminder helpers', () => {
    it('records memory writes only when a tracked write tool finishes without error', () => {
        const tracker = new MemoryReminderTracker({ writeReminderAfterTurns: 2 });
        const attempt = new MemoryWriteAttemptTracker();

        expect(tracker.nextReminder('bot-1', true))
            .toBeUndefined();

        // A failed write must not reset the counter.
        attempt.onToolStarted('call-1', 'mcp__memory__memory_write_page', { workspace: 'cloudbot' });
        expect(attempt.onToolFinished('call-1', true))
            .toBe(false);

        // A successful read must not reset the counter.
        attempt.onToolStarted('call-2', 'call_mcp_tool', { ServerName: 'memory', ToolName: 'memory_query', Arguments: {} });
        expect(attempt.onToolFinished('call-2', false))
            .toBe(false);

        // A successful write via agy call_mcp_tool resets the counter.
        attempt.onToolStarted('call-3', 'call_mcp_tool', { ServerName: 'memory', ToolName: 'memory_write_page', Arguments: {} });
        if (attempt.onToolFinished('call-3', false)) {
            tracker.recordMemoryWrite('bot-1');
        }

        expect(tracker.nextReminder('bot-1', true))
            .toBeUndefined();
        expect(tracker.nextReminder('bot-1', true))
            .toBe(PERIODIC_MEMORY_REMINDER);
    });

    it('recognizes manual compaction and reset slash commands', () => {
        expect(isSessionResetCommand('/compact'))
            .toBe(true);
        expect(isSessionResetCommand('/compact keep decisions'))
            .toBe(true);
        expect(isSessionResetCommand('/clear'))
            .toBe(true);
        expect(isSessionResetCommand('/new'))
            .toBe(true);
        expect(isSessionResetCommand('/help'))
            .toBe(false);
        expect(isSessionResetCommand('/compactness'))
            .toBe(false);
        expect(isSessionResetCommand('compact'))
            .toBe(false);
        expect(isCompactionCommand('/compact'))
            .toBe(true);
        expect(isCompactionCommand('/clear'))
            .toBe(false);
        expect(isNewConversationCommand('/clear'))
            .toBe(true);
        expect(isNewConversationCommand('/new topic'))
            .toBe(true);
        expect(isNewConversationCommand('/compact'))
            .toBe(false);
    });

    it('tracks fresh-conversation briefings and post-compaction recaps without dropping state when disconnected or only peeked', () => {
        const tracker = new MemoryReminderTracker({ writeReminderAfterTurns: 8 });

        // A brand new conversation (null sessionId) requests a project brief once connected.
        expect(tracker.peekContextKind('bot-1', null, false))
            .toBe('none');
        expect(tracker.peekContextKind('bot-1', null, true))
            .toBe('brief');
        expect(tracker.consumeContextKind('bot-1', null, true))
            .toBe('brief');

        // A normal resumed turn requests neither brief nor recap.
        expect(tracker.peekContextKind('bot-1', 'sess-1', true))
            .toBe('none');

        // Compaction (including /compact and idle compaction) queues a one-shot recap anchor.
        tracker.recordSessionResetCommand('bot-1', '/compact keep details');
        expect(tracker.peekContextKind('bot-1', 'sess-1', false))
            .toBe('none');
        expect(tracker.peekContextKind('bot-1', 'sess-1', true))
            .toBe('recap');
        // Peeking twice does not lose the pending recap.
        expect(tracker.peekContextKind('bot-1', 'sess-1', true))
            .toBe('recap');
        expect(tracker.consumeContextKind('bot-1', 'sess-1', true))
            .toBe('recap');
        expect(tracker.peekContextKind('bot-1', 'sess-1', true))
            .toBe('none');

        // /clear and /new queue a fresh brief even if the CLI kept the same sessionId.
        tracker.recordSessionResetCommand('bot-1', '/clear');
        expect(tracker.consumeContextKind('bot-1', 'sess-1', true))
            .toBe('brief');
        expect(tracker.peekContextKind('bot-1', 'sess-1', true))
            .toBe('none');

        // recordRestart also queues a fresh brief.
        tracker.recordRestart('bot-1');
        expect(tracker.consumeContextKind('bot-1', 'sess-2', true))
            .toBe('brief');
    });

    it('replaces or appends a restart reminder without altering prompts when ai-memory is off', () => {
        expect(replacePromptReminder('base prompt', undefined, undefined))
            .toBe('base prompt');
        expect(replacePromptReminder('base prompt', undefined, POST_COMPACT_MEMORY_REMINDER))
            .toBe(`base prompt\n\n${POST_COMPACT_MEMORY_REMINDER}`);
        expect(
            replacePromptReminder(`base prompt\n\n${PERIODIC_MEMORY_REMINDER}`, PERIODIC_MEMORY_REMINDER, POST_COMPACT_MEMORY_REMINDER),
        )
            .toBe(`base prompt\n\n${POST_COMPACT_MEMORY_REMINDER}`);
    });
});
