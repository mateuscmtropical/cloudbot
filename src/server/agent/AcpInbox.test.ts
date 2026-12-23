import { describe, expect, it, vi } from 'vitest';

import { AcpInbox } from './AcpInbox.ts';
import type { AcpMidTurnMethod } from './AcpInbox.ts';
import type { TurnImage, TurnInbox } from './AgentRunner.ts';

interface SentCall {
    method: string;
    params: Record<string, unknown>;
}

interface Harness {
    acpInbox: AcpInbox;
    inbox: TurnInbox;
    calls: SentCall[];
    read: string[];
    newReplies: () => number;
    deliver: (text: string, images?: TurnImage[]) => Promise<boolean>;
}

const SESSION_ID = 'session-1';
const PICTURE: TurnImage = { mediaType: 'image/png', data: 'cGl4ZWxz' };

function makeInbox(method: AcpMidTurnMethod, answer: (call: SentCall) => Record<string, unknown> = () => ({ outcome: 'injected' }), canImage = true): Harness {
    const inbox: TurnInbox = {};
    const calls: SentCall[] = [];
    const read: string[] = [];
    let replyCount = 0;
    const acpInbox = new AcpInbox({
        method,
        sessionId: SESSION_ID,
        inbox,
        canImage,
        call: (calledMethod, params) => {
            const sentCall = { method: calledMethod, params };

            calls.push(sentCall);

            return Promise.resolve({ result: answer(sentCall) });
        },
        exited: new Promise(() => undefined),
        onNewReply: () => {
            replyCount += 1;
        },
    });

    acpInbox.open();

    const deliver = async (text: string, images: TurnImage[] = []): Promise<boolean> => {
        const onRead = (): void => {
            read.push(text);
        };

        return await inbox.deliver?.({ text, images, onRead }) ?? false;
    };

    return { acpInbox, inbox, calls, read, newReplies: () => replyCount, deliver };
}

function writeText(acpInbox: AcpInbox, text: string, messageId?: string): void {
    acpInbox.noteUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, ...(messageId === undefined ? {} : { messageId }) });
}

function startTool(acpInbox: AcpInbox, toolCallId: string): void {
    acpInbox.noteUpdate({ sessionUpdate: 'tool_call', toolCallId, status: 'pending' });
}

function endTool(acpInbox: AcpInbox, toolCallId: string): void {
    acpInbox.noteUpdate({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' });
}

function noteGrok(acpInbox: AcpInbox, update: Record<string, unknown>): void {
    acpInbox.noteNotification('_x.ai/session_notification', { sessionId: SESSION_ID, update });
}

function startGrokTurn(acpInbox: AcpInbox, runningPromptId: string, runningText: string): void {
    acpInbox.noteNotification('_x.ai/queue/changed', { sessionId: SESSION_ID, entries: [], runningPromptId, runningText });
}

describe('AcpInbox', () => {
    it('steers the messages in order, with their pictures, and counts them as read once the agent answers', async () => {
        const { acpInbox, calls, read, deliver } = makeInbox('steering');

        startTool(acpInbox, 'tool-1');

        const isFirstTaken = await deliver('second', [PICTURE]);
        const isNextTaken = await deliver('third');

        expect([isFirstTaken, isNextTaken])
            .toEqual([true, true]);
        expect(calls)
            .toEqual([
                { method: '_session/steering', params: { sessionId: SESSION_ID, prompt: [{ type: 'text', text: 'second' }, { type: 'image', mimeType: 'image/png', data: 'cGl4ZWxz' }] } },
                { method: '_session/steering', params: { sessionId: SESSION_ID, prompt: [{ type: 'text', text: 'third' }] } },
            ]);

        endTool(acpInbox, 'tool-1');
        expect(read)
            .toEqual([]);

        writeText(acpInbox, 'Both seen.');
        expect(read)
            .toEqual(['second', 'third']);
    });

    it('waits for the last of several tools before a message counts as read', async () => {
        const { acpInbox, read, deliver } = makeInbox('steering');

        startTool(acpInbox, 'tool-1');
        startTool(acpInbox, 'tool-2');
        await deliver('second');
        endTool(acpInbox, 'tool-1');
        writeText(acpInbox, 'still on the old step');

        expect(read)
            .toEqual([]);

        endTool(acpInbox, 'tool-2');
        writeText(acpInbox, 'Seen.');

        expect(read)
            .toEqual(['second']);
    });

    it('leaves a message unread when the owner stops the turn, also when the agent writes a note about it', async () => {
        const { acpInbox, read, inbox, deliver } = makeInbox('steering');

        startTool(acpInbox, 'tool-1');
        await deliver('second');
        acpInbox.stopReading();
        endTool(acpInbox, 'tool-1');
        writeText(acpInbox, 'Info: Operation cancelled by user');
        await acpInbox.close(true);

        expect(read)
            .toEqual([]);
        expect(inbox.deliver)
            .toBeUndefined();
    });

    it('counts a message as read when the agent ends the prompt by itself', async () => {
        const { acpInbox, read, deliver } = makeInbox('steering');

        writeText(acpInbox, 'First answer.', 'reply-1');
        await deliver('second');
        writeText(acpInbox, 'Second answer.', 'reply-2');

        expect(read)
            .toEqual([]);

        await acpInbox.close(false);

        expect(read)
            .toEqual(['second']);
    });

    it('offers a message again while the agent has no prompt to steer yet', async () => {
        let answerCount = 0;
        const { calls, deliver } = makeInbox('steering', () => {
            answerCount += 1;

            return { outcome: answerCount === 1 ? 'promptRequired' : 'injected' };
        });

        const isTaken = await deliver('second');

        expect(isTaken)
            .toBe(true);
        expect(calls)
            .toHaveLength(2);
    });

    it('splits the reply when an answer with a new id follows a new message', async () => {
        const { acpInbox, newReplies, deliver } = makeInbox('steering');

        writeText(acpInbox, 'One', 'reply-1');
        writeText(acpInbox, ' more', 'reply-1');
        await deliver('second');
        writeText(acpInbox, '.', 'reply-1');

        expect(newReplies())
            .toBe(0);

        writeText(acpInbox, 'Two', 'reply-2');

        expect(newReplies())
            .toBe(1);
    });

    it('refuses a message with a picture for an agent that reads none, so it waits for its own turn', async () => {
        const { calls, deliver } = makeInbox('steering', undefined, false);

        const isTaken = await deliver('look', [PICTURE]);

        expect(isTaken)
            .toBe(false);
        expect(calls)
            .toEqual([]);
    });

    it('gives Qwen Code every waiting message when it asks', async () => {
        const { acpInbox, calls, read, deliver } = makeInbox('drain');

        startTool(acpInbox, 'tool-1');
        await deliver('second');
        await deliver('third', [PICTURE]);

        // A send-now call during a tool could end the tool or a question that waits for the owner.
        expect(calls)
            .toEqual([]);
        endTool(acpInbox, 'tool-1');
        expect(acpInbox.answerRequest('craft/drainMidTurnQueue', { sessionId: SESSION_ID, waitForUserInput: true }))
            .toEqual({ available: true });
        expect(acpInbox.answerRequest('craft/drainMidTurnQueue', { sessionId: SESSION_ID }))
            .toEqual({ items: [
                { content: [{ type: 'text', text: 'second' }] },
                { content: [{ type: 'text', text: 'third' }, { type: 'image', mimeType: 'image/png', data: 'cGl4ZWxz' }] },
            ] });
        expect(acpInbox.answerRequest('craft/drainMidTurnQueue', { sessionId: SESSION_ID }))
            .toEqual({ items: [] });

        writeText(acpInbox, '');
        expect(read)
            .toEqual([]);

        writeText(acpInbox, 'Seen.');
        expect(read)
            .toEqual(['second', 'third']);
    });

    it('asks Qwen Code to take a message at once while it only writes, and keeps one it never asked for unread', async () => {
        const { acpInbox, calls, read, deliver } = makeInbox('drain');

        await deliver('second');

        expect(calls)
            .toEqual([{ method: 'craft/midTurnSendNow', params: { sessionId: SESSION_ID } }]);

        await acpInbox.close(false);

        expect(read)
            .toEqual([]);
    });

    it('answers no other request and no other session', () => {
        const { acpInbox } = makeInbox('drain');

        expect(acpInbox.answerRequest('fs/read_text_file', { sessionId: SESSION_ID }))
            .toBeUndefined();
        expect(acpInbox.answerRequest('craft/drainMidTurnQueue', { sessionId: 'session-2' }))
            .toBeUndefined();
    });

    it('counts a Grok interjection as read after the answer that has it', async () => {
        const { acpInbox, calls, read, deliver } = makeInbox('interject', () => ({ result: { status: 'queued' } }));

        startTool(acpInbox, 'tool-1');
        await deliver('second');
        endTool(acpInbox, 'tool-1');
        writeText(acpInbox, 'Se');

        expect(calls)
            .toEqual([{ method: '_x.ai/interject', params: { sessionId: SESSION_ID, text: 'second', interjectionId: 'cloudbot-1' } }]);
        expect(read)
            .toEqual([]);

        noteGrok(acpInbox, { sessionUpdate: 'response_completed' });

        expect(read)
            .toEqual(['second']);
    });

    it('does not count a Grok interjection as read after an answer that was on its way without it', async () => {
        const { acpInbox, read, deliver } = makeInbox('interject');

        await deliver('second');
        noteGrok(acpInbox, { sessionUpdate: 'response_completed' });

        expect(read)
            .toEqual([]);

        noteGrok(acpInbox, { sessionUpdate: 'response_completed' });

        expect(read)
            .toEqual(['second']);
    });

    it('stays for the turns Grok starts for messages that came as the prompt ended', async () => {
        const { acpInbox, read, deliver } = makeInbox('interject');
        const onClosed = vi.fn();

        noteGrok(acpInbox, { sessionUpdate: 'response_completed' });
        await deliver('second');
        await deliver('third');
        startGrokTurn(acpInbox, 'interject-fallback-1', 'second');

        const closing = acpInbox.close(false)
            .then(onClosed);

        noteGrok(acpInbox, { sessionUpdate: 'response_completed' });
        expect(read)
            .toEqual(['second']);

        noteGrok(acpInbox, { sessionUpdate: 'turn_completed', prompt_id: 'interject-fallback-1', stop_reason: 'end_turn' });
        startGrokTurn(acpInbox, 'interject-fallback-2', 'third');
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(onClosed).not.toHaveBeenCalled();

        noteGrok(acpInbox, { sessionUpdate: 'response_completed' });
        noteGrok(acpInbox, { sessionUpdate: 'turn_completed', prompt_id: 'interject-fallback-2', stop_reason: 'end_turn' });
        await closing;

        expect(read)
            .toEqual(['second', 'third']);
    });

    it('ends at once when the owner stops a turn Grok started for a late message, and keeps the message unread', async () => {
        const { acpInbox, read, deliver } = makeInbox('interject');

        await deliver('second');
        startGrokTurn(acpInbox, 'interject-fallback-1', 'second');

        const closing = acpInbox.close(false);

        acpInbox.stopReading();
        await closing;

        expect(read)
            .toEqual([]);
    });
});
