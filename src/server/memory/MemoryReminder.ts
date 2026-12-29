import { isAiMemoryWriteToolCall } from '../../shared/aiMemory.ts';

// Eight turns is long enough for durable decisions to pile up without nagging during short exchanges.
const DEFAULT_MEMORY_REMINDER_INTERVAL = 8;

const PERIODIC_MEMORY_REMINDER = 'Memory check: if you learned or changed anything durable during recent work (standing order, preference, correction, decision with reason, gotcha, or project milestone), update the matching page (_rules/, decisions/, gotchas/, procedures/, or notes/<project>.md) and remove stale notes, never secrets. Skip this for small talk, status checks, routine or loop ticks, or when nothing durable changed.';

const POST_COMPACT_MEMORY_REMINDER = 'Memory check: this conversation was compacted or restarted. Before any non-trivial task, search memory first to recover relevant context (do not claim a handoff after compaction), and incrementally record durable facts as you work, never secrets. Skip this for small talk or simple status checks.';

const SESSION_RESET_COMMAND = /^\/(?:compact|clear|new)(?:\s|$)/i;
const COMPACTION_COMMAND = /^\/compact(?:\s|$)/i;
const NEW_CONVERSATION_COMMAND = /^\/(?:clear|new)(?:\s|$)/i;

type TurnMemoryContextKind = 'none' | 'brief' | 'recap';

function isSessionResetCommand(prompt: string): boolean {
    const trimmed = prompt.trim();

    return SESSION_RESET_COMMAND.test(trimmed);
}

function isCompactionCommand(prompt: string): boolean {
    const trimmed = prompt.trim();

    return COMPACTION_COMMAND.test(trimmed);
}

function isNewConversationCommand(prompt: string): boolean {
    const trimmed = prompt.trim();

    return NEW_CONVERSATION_COMMAND.test(trimmed);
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
    pendingContextMode: TurnMemoryContextKind;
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

    // Marks the next real turn after compaction to fetch a post-compaction anchor and get a post-reset reminder.
    recordCompaction(conversationKey: string): void {
        const state = this.getOrCreateState(conversationKey);

        state.needsPostResetReminder = true;
        state.pendingContextMode = 'recap';
        state.turnsSinceWrite = 0;
        state.hasRemindedWrite = false;
    }

    // Marks the next real turn after a conversation reset or fresh inline session to fetch a project briefing.
    recordRestart(conversationKey: string): void {
        const state = this.getOrCreateState(conversationKey);

        state.needsPostResetReminder = true;
        state.pendingContextMode = 'brief';
        state.turnsSinceWrite = 0;
        state.hasRemindedWrite = false;
    }

    // Keeps compatibility with callers that mark compaction through one method. A null sessionId still resolves to brief.
    recordCompactionOrRestart(conversationKey: string): void {
        this.recordCompaction(conversationKey);
    }

    // Distinguishes /compact (post-compaction recap anchor) from /clear or /new (fresh conversation briefing).
    recordSessionResetCommand(conversationKey: string, prompt: string): void {
        if (isCompactionCommand(prompt)) {
            this.recordCompaction(conversationKey);

            return;
        }

        if (isNewConversationCommand(prompt)) {
            this.recordRestart(conversationKey);
        }
    }

    // Returns which memory context block to fetch for this turn without consuming pending state yet.
    peekContextKind(conversationKey: string, sessionId: string | null, isConnected: boolean): TurnMemoryContextKind {
        if (!isConnected) {
            return 'none';
        }

        if (sessionId === null) {
            return 'brief';
        }

        const state = this.stateByConversation.get(conversationKey);

        return state?.pendingContextMode ?? 'none';
    }

    // Consumes the pending context mode once a turn is committed to run, so an aborted startup fetch never drops it.
    consumeContextKind(conversationKey: string, sessionId: string | null, isConnected: boolean): TurnMemoryContextKind {
        const kind = this.peekContextKind(conversationKey, sessionId, isConnected);

        if (kind === 'none') {
            return 'none';
        }

        const state = this.stateByConversation.get(conversationKey);

        if (state !== undefined) {
            state.pendingContextMode = 'none';
        }

        return kind;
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
            pendingContextMode: 'none',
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
    isCompactionCommand,
    isNewConversationCommand,
    isSessionResetCommand,
    replacePromptReminder,
};
export type { MemoryReminderTrackerOptions, TurnMemoryContextKind };
