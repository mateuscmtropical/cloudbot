import type { TurnImage, TurnInbox, TurnMessage } from './AgentRunner.ts';

// How an agent takes a message in the middle of a prompt. ACP v1 has no standard way, so each of these is an extension:
// - steering: the agent says `_meta.steering.supported` when it starts and takes `_session/steering` (OpenCode, Copilot).
// - interject: Grok takes `_x.ai/interject`. After the prompt it answers a late one in a turn of its own.
// - drain: Qwen Code asks for the waiting messages itself with `craft/drainMidTurnQueue`.
type AcpMidTurnMethod = 'steering' | 'interject' | 'drain';

interface AcpAnswer {
    result?: Record<string, unknown>;
    error?: { message?: string };
}

interface AcpInboxOptions {
    method: AcpMidTurnMethod;
    sessionId: string;
    inbox: TurnInbox;
    canImage: boolean;
    call: (method: string, params: Record<string, unknown>) => Promise<AcpAnswer>;
    // Resolves when the agent process is gone, so nothing waits for it for ever.
    exited: Promise<void>;
    // Called before the first text of an answer that follows a new message, so the chat shows it as a reply of its own.
    onNewReply: () => void;
}

interface TakenMessage {
    message: TurnMessage;
    // False until the agent said that it took the message.
    isAccepted: boolean;
    // The steps that must end before the agent can have seen the message.
    stepsLeft: number;
}

const DRAIN_METHOD = 'craft/drainMidTurnQueue';
const SEND_NOW_METHOD = 'craft/midTurnSendNow';
const STEERING_METHOD = '_session/steering';
const INTERJECT_METHOD = '_x.ai/interject';
const FALLBACK_PROMPT_PREFIX = 'interject-fallback-';
// An agent that is still starting its turn answers that it needs a prompt, so the message is offered again.
const RETRY_MS = 300;
const ANSWER_GRACE_MS = 5000;
// How long Grok may take to start a turn of its own for a message that came just as the prompt ended.
const FALLBACK_START_MS = 1500;
const MODEL_OUTPUT_KINDS = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call']);

function readRecord(value: unknown): Record<string, unknown> {
    return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

function sleep(milliseconds: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, milliseconds)
            .unref();
    });
}

function toContent(text: string, images: TurnImage[]): Record<string, unknown>[] {
    const imageBlocks = images.map(image => ({ type: 'image', mimeType: image.mediaType, data: image.data }));

    return text === '' && imageBlocks.length > 0 ? imageBlocks : [{ type: 'text', text }, ...imageBlocks];
}

// Hands new messages of the owner to an ACP agent while its prompt runs. A message counts as read only when the agent wrote
// something after the step that took it in. Until then a Stop sends it back to the queue, so it is never lost.
class AcpInbox {
    private readonly options: AcpInboxOptions;
    // Messages that wait until Qwen Code asks for them.
    private readonly waiting: TurnMessage[] = [];
    private taken: TakenMessage[] = [];
    private readonly offers = new Set<Promise<boolean>>();
    private readonly openToolCalls = new Set<string>();
    private isOpen = false;
    private isStopped = false;
    private hasTakenAny = false;
    private hasExited = false;
    private lastReplyId: string | undefined;
    private nextInterjection = 1;
    private fallbackPromptId: string | undefined;
    private readonly fallbackWaiters: (() => void)[] = [];

    constructor(options: AcpInboxOptions) {
        this.options = options;
        void options.exited.then(() => {
            this.hasExited = true;
        });
    }

    // Called once the prompt was sent.
    open(): void {
        this.isOpen = true;
        this.options.inbox.deliver = (message: TurnMessage): boolean | Promise<boolean> => {
            // Without image support the message waits for a turn of its own, which tells the owner so.
            if (!this.isOpen || this.isStopped || (!this.options.canImage && (message.images ?? []).length > 0)) {
                return false;
            }

            if (this.options.method === 'drain') {
                this.waiting.push(message);
                this.pullWaiting();

                return true;
            }

            const offer = this.options.method === 'steering' ? this.steer(message) : this.interject(message);

            this.offers.add(offer);
            void offer.finally(() => {
                this.offers.delete(offer);
            });

            return offer;
        };
        this.options.inbox.onOpen?.();
    }

    // Called when CloudBot ends the prompt. Copilot then writes a note of its own, which must not count as an answer to a message.
    stopReading(): void {
        this.isStopped = true;
        this.wakeFallbackWaiters();
    }

    // Follows the updates of the session to learn when the agent has seen a message.
    noteUpdate(update: Record<string, unknown>): void {
        const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';
        const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
        const isEmptyText = kind.endsWith('_chunk') && readRecord(update.content).text === '';
        // Qwen Code sends empty text around each answer, also before the model wrote anything.
        const isModelOutput = MODEL_OUTPUT_KINDS.has(kind) && !isEmptyText;
        const isToolOver = kind === 'tool_call_update' && (update.status === 'completed' || update.status === 'failed');

        if (isToolOver) {
            this.openToolCalls.delete(toolCallId);
        }

        // OpenCode and Copilot give each answer an id.
        if (kind === 'agent_message_chunk' && typeof update.messageId === 'string') {
            if (this.hasTakenAny && this.lastReplyId !== undefined && this.lastReplyId !== update.messageId) {
                this.options.onNewReply();
            }

            this.lastReplyId = update.messageId;
        }

        // Grok tells the end of each model answer, which is exact. The others are followed by their steps.
        if (this.options.method !== 'interject') {
            if (isToolOver && this.openToolCalls.size === 0) {
                this.endStep();
            } else if (isModelOutput && this.openToolCalls.size === 0) {
                this.settleRead();
            }
        }

        if (kind === 'tool_call' && update.status !== 'completed' && update.status !== 'failed') {
            this.openToolCalls.add(toolCallId);
        }
    }

    // Grok's own notifications. Other agents send none that matter here.
    noteNotification(method: string, params: Record<string, unknown>): void {
        if (this.options.method !== 'interject' || params.sessionId !== this.options.sessionId) {
            return;
        }

        const update = readRecord(params.update);

        if (method === '_x.ai/session_notification' && update.sessionUpdate === 'response_completed') {
            if (this.hasTakenAny) {
                this.options.onNewReply();
            }

            this.endStep();
            this.settleRead();
        }

        if (method === '_x.ai/queue/changed' && typeof params.runningPromptId === 'string' && params.runningPromptId.startsWith(FALLBACK_PROMPT_PREFIX)) {
            if (this.fallbackPromptId !== params.runningPromptId) {
                this.fallbackPromptId = params.runningPromptId;
                this.startFallbackTurn(params.runningText);
            }

            this.wakeFallbackWaiters();
        }

        if (method === '_x.ai/session_notification' && update.sessionUpdate === 'turn_completed' && this.fallbackPromptId !== undefined && update.prompt_id === this.fallbackPromptId) {
            this.fallbackPromptId = undefined;
            this.wakeFallbackWaiters();
        }
    }

    // Answers a request of the agent for the waiting messages. Undefined means it asked for something else.
    answerRequest(method: string, params: Record<string, unknown>): Record<string, unknown> | undefined {
        if (this.options.method !== 'drain' || method !== DRAIN_METHOD || params.sessionId !== this.options.sessionId) {
            return undefined;
        }

        // Qwen Code can also ask whether a message waits, without taking it.
        if (params.waitForUserInput === true) {
            return { available: this.waiting.length > 0 };
        }

        const drained = this.isOpen && !this.isStopped ? this.waiting.splice(0) : [];

        drained.forEach((message) => {
            this.taken.push({ message, isAccepted: true, stepsLeft: 0 });
        });

        if (drained.length > 0) {
            this.options.onNewReply();
        }

        return { items: drained.map(message => ({ content: toContent(message.text, message.images ?? []) })) };
    }

    // Called when the prompt ended. A message that was not read stays unread, and the chat then runs it in the next turn.
    async close(isCancelled: boolean): Promise<void> {
        this.isOpen = false;
        this.options.inbox.deliver = undefined;

        const answered = Promise.allSettled(this.offers);

        await Promise.race([answered, this.options.exited, sleep(ANSWER_GRACE_MS)]);

        if (isCancelled) {
            return;
        }

        if (this.options.method === 'interject') {
            await this.awaitFallbackTurns();

            return;
        }

        // The agent ended the prompt by itself, so it saw every message it took.
        this.taken.forEach((entry) => {
            entry.stepsLeft = 0;
        });
        this.settleRead();
    }

    private async steer(message: TurnMessage): Promise<boolean> {
        const entry = this.take(message, 1);
        const answer = await this.options.call(STEERING_METHOD, { sessionId: this.options.sessionId, prompt: toContent(message.text, message.images ?? []) });

        if (answer.error === undefined && answer.result?.outcome === 'injected') {
            entry.isAccepted = true;
            this.hasTakenAny = true;

            return true;
        }

        this.taken = this.taken.filter(other => other !== entry);

        if (answer.error !== undefined) {
            return false;
        }

        await Promise.race([sleep(RETRY_MS), this.options.exited]);

        return this.isOpen && !this.hasExited ? this.steer(message) : false;
    }

    private async interject(message: TurnMessage): Promise<boolean> {
        const interjectionId = `cloudbot-${this.nextInterjection.toString()}`;

        this.nextInterjection += 1;

        // While a tool runs, the next answer of the model has the message. Otherwise an answer may be on its way without it.
        const entry = this.take(message, this.openToolCalls.size > 0 ? 1 : 2);
        const answer = await this.options.call(INTERJECT_METHOD, {
            sessionId: this.options.sessionId,
            text: message.text,
            interjectionId,
            ...((message.images ?? []).length === 0 ? {} : { content: toContent(message.text, message.images ?? []) }),
        });

        if (answer.error === undefined) {
            entry.isAccepted = true;
            this.hasTakenAny = true;

            return true;
        }

        this.taken = this.taken.filter(other => other !== entry);

        return false;
    }

    private take(message: TurnMessage, stepsLeft: number): TakenMessage {
        const entry = { message, isAccepted: false, stepsLeft };

        this.taken.push(entry);

        return entry;
    }

    // Qwen Code asks after each tool. While it only writes, this makes it ask now. During a tool the same call could end the
    // tool or a question that waits for the owner, so the message then waits for the end of that tool.
    private pullWaiting(): void {
        if (this.openToolCalls.size === 0) {
            void this.options.call(SEND_NOW_METHOD, { sessionId: this.options.sessionId });
        }
    }

    private endStep(): void {
        // A step that ended before the agent took the message cannot have it.
        this.taken.filter(entry => entry.isAccepted)
            .forEach((entry) => {
                entry.stepsLeft = Math.max(0, entry.stepsLeft - 1);
            });
    }

    private settleRead(): void {
        if (this.isStopped) {
            return;
        }

        const read = this.taken.filter(entry => entry.isAccepted && entry.stepsLeft === 0);

        this.taken = this.taken.filter(entry => !read.includes(entry));
        read.forEach((entry) => {
            entry.message.onRead?.();
        });
    }

    // The turn answers the message it was started for first. The other messages join it later or get a turn after it.
    private startFallbackTurn(text: unknown): void {
        const started = this.taken.find(entry => entry.message.text === text) ?? this.taken[0];

        this.taken.forEach((entry) => {
            entry.stepsLeft = entry === started ? 1 : 2;
        });
        this.options.onNewReply();
    }

    // Grok runs a message that came too late for the prompt in a turn of its own, so the engine stays until the last of these ends.
    private async awaitFallbackTurns(): Promise<void> {
        if (this.taken.length === 0 || this.isStopped || this.hasExited) {
            return;
        }

        if (this.fallbackPromptId === undefined) {
            await Promise.race([this.nextFallbackChange(), sleep(FALLBACK_START_MS), this.options.exited]);
        }

        if (this.fallbackPromptId === undefined) {
            // Grok ended the prompt without a turn for the message, so an answer that ended since then had it.
            this.taken.filter(entry => entry.stepsLeft === 1)
                .forEach((entry) => {
                    entry.stepsLeft = 0;
                });
            this.settleRead();

            return;
        }

        await Promise.race([this.nextFallbackChange(), this.options.exited]);
        await this.awaitFallbackTurns();
    }

    private nextFallbackChange(): Promise<void> {
        return new Promise((resolve) => {
            this.fallbackWaiters.push(resolve);
        });
    }

    private wakeFallbackWaiters(): void {
        this.fallbackWaiters.splice(0)
            .forEach((wake) => {
                wake();
            });
    }
}

export { AcpInbox };
export type { AcpMidTurnMethod };
