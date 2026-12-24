import { isAiMemoryWriteToolCall } from '../../shared/aiMemory.ts';

// Eight turns is long enough for durable decisions to pile up without nagging during short exchanges.
const DEFAULT_MEMORY_REMINDER_INTERVAL = 8;

const PERIODIC_MEMORY_REMINDER = 'Memory reminder: several turns have passed without a memory update. If any durable owner orders, decisions, project state or open tasks came up, update the matching topic page (_rules/, decisions/, or notes/<project>.md) on the memory server and remove stale notes, never secrets. Skip this if nothing durable changed.';

const POST_COMPACT_MEMORY_REMINDER = 'Memory reminder: this conversation was compacted or restarted. Read your project pages on the memory server before acting, and save any missing owner orders, decisions, project state or open tasks to the right topic page, never secrets.';

const SESSION_RESET_COMMAND = /^\/(?:compact|clear|new)(?:\s|$)/i;

function isSessionResetCommand(prompt: string): boolean {
    const trimmed = prompt.trim();

    return SESSION_RESET_COMMAND.test(trimmed);
}

// Replaces an unconsumed reminder at the end of a built system prompt so a retried restarted turn gets exactly one.
function replacePromptReminder(
    profilePrompt: string,
    previousReminder: string | undefined,
    nextReminder: string | undefined,
): string {
    if (nextReminder === undefined) {
        return profilePrompt;
    }

    if (previousReminder !== undefined && profilePrompt.endsWith(previousReminder)) {
        return `${profilePrompt.slice(0, -previousReminder.length)}${nextReminder}`;
    }

    return `${profilePrompt}\n\n${nextReminder}`;
}

// Tracks in-flight memory write tool calls within one attempt so only completed, non-error writes reset the reminder.
class MemoryWriteAttemptTracker {
    private readonly writeToolIds = new Set<string>();

    onToolStarted(toolUseId: string, toolName: string, input?: unknown): void {
        if (isAiMemoryWriteToolCall(toolName, input)) {
            this.writeToolIds.add(toolUseId);
        }
    }

    onToolFinished(toolUseId: string, isError: boolean): boolean {
        const wasMemoryWrite = this.writeToolIds.delete(toolUseId);

        return wasMemoryWrite && !isError;
    }
}

interface ConversationReminderState {
    turnsSinceWrite: number;
    hasRemindedWrite: boolean;
    needsPostResetReminder: boolean;
}

interface MemoryReminderTrackerOptions {
    writeReminderAfterTurns?: number | undefined;
}

// Tracks per-conversation memory writes and compactions so CloudBot can inject a cheap, one-shot system-prompt
// reminder on active turns only. It never schedules turns, so an idle bot is never woken up.
class MemoryReminderTracker {
    private readonly writeReminderAfterTurns: number;
    private readonly stateByConversation = new Map<string, ConversationReminderState>();

    constructor(options: MemoryReminderTrackerOptions = {}) {
        const interval = options.writeReminderAfterTurns ?? DEFAULT_MEMORY_REMINDER_INTERVAL;

        if (!Number.isInteger(interval) || interval < 1) {
            throw new RangeError('writeReminderAfterTurns must be an integer greater than or equal to 1.');
        }

        this.writeReminderAfterTurns = interval;
    }

    // Called only when a main turn is about to start. Returns undefined when ai-memory is not connected.
    nextReminder(conversationKey: string, isConnected: boolean): string | undefined {
        if (!isConnected) {
            return undefined;
        }

        const state = this.getOrCreateState(conversationKey);

        if (state.needsPostResetReminder) {
            state.needsPostResetReminder = false;
            state.turnsSinceWrite = 0;
            state.hasRemindedWrite = false;

            return POST_COMPACT_MEMORY_REMINDER;
        }

        state.turnsSinceWrite += 1;

        if (state.turnsSinceWrite >= this.writeReminderAfterTurns && !state.hasRemindedWrite) {
            state.hasRemindedWrite = true;

            return PERIODIC_MEMORY_REMINDER;
        }

        return undefined;
    }

    // Resets the turn counter when the bot writes, patches, or deletes a page on the memory server.
    recordToolCall(conversationKey: string, toolName: string, input?: unknown): boolean {
        if (!isAiMemoryWriteToolCall(toolName, input)) {
            return false;
        }

        this.recordMemoryWrite(conversationKey);

        return true;
    }

    recordMemoryWrite(conversationKey: string): void {
        const state = this.getOrCreateState(conversationKey);

        state.turnsSinceWrite = 0;
        state.hasRemindedWrite = false;
    }

    // Marks the next real turn to reread memory pages after compaction or a conversation restart.
    recordCompactionOrRestart(conversationKey: string): void {
        const state = this.getOrCreateState(conversationKey);

        state.needsPostResetReminder = true;
        state.turnsSinceWrite = 0;
        state.hasRemindedWrite = false;
    }

    clear(conversationKey: string): void {
        this.stateByConversation.delete(conversationKey);
    }

    private getOrCreateState(conversationKey: string): ConversationReminderState {
        const existing = this.stateByConversation.get(conversationKey);

        if (existing !== undefined) {
            return existing;
        }

        const created: ConversationReminderState = {
            turnsSinceWrite: 0,
            hasRemindedWrite: false,
            needsPostResetReminder: false,
        };

        this.stateByConversation.set(conversationKey, created);

        return created;
    }
}

export {
    DEFAULT_MEMORY_REMINDER_INTERVAL,
    MemoryReminderTracker,
    MemoryWriteAttemptTracker,
    PERIODIC_MEMORY_REMINDER,
    POST_COMPACT_MEMORY_REMINDER,
    isSessionResetCommand,
    replacePromptReminder,
};
export type { MemoryReminderTrackerOptions };
