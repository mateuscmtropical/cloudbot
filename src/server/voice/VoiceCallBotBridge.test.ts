import { describe, expect, it, vi } from 'vitest';

import type { BotSummary, ChatEvent, ChatMessage } from '../../shared/chatTypes.ts';
import { VoiceCallBotBridge } from './VoiceCallBotBridge.ts';
import type { VoiceCallChatAdapter } from './VoiceCallBotBridge.ts';

function makeBot(overrides: Partial<BotSummary> = {}): BotSummary {
    return {
        id: 'bot-1',
        name: 'Atlas',
        title: 'Research assistant',
        mascotColor: 'blue',
        mascotShape: 'puff',
        mascotEyes: 'dots',
        mascotWeather: 'auto',
        mascotBolt: 'down',
        lastMessagePreview: '',
        hasUnread: false,
        lastMessageSequence: 1,
        threads: [{ id: 'thread-1', lastMessageSequence: 1 }],
        ...overrides,
    };
}

function makeMessage(id: string, sequence: number, role: 'user' | 'assistant', body: ChatMessage['body']): ChatMessage {
    return {
        id,
        botId: 'bot-1',
        role,
        createdAt: Date.now(),
        sequence,
        body,
    };
}

function createFakeChat(): {
    adapter: VoiceCallChatAdapter;
    emit: (event: ChatEvent) => void;
    setRunning: (running: boolean) => void;
    storedMessages: ChatMessage[];
    sendCalls: Array<{ botId: string; text: string; author: string | undefined }>;
} {
    const listeners = new Set<(event: ChatEvent) => void>();
    const storedMessages: ChatMessage[] = [];
    const sendCalls: Array<{ botId: string; text: string; author: string | undefined }> = [];
    let nextSequence = 10;
    let isRunning = false;

    const emit = (event: ChatEvent): void => {
        if (event.type === 'message') {
            storedMessages.push(event.message);
        }

        listeners.forEach((listener) => {
            listener(event);
        });
    };

    const adapter: VoiceCallChatAdapter = {
        hasBot: vi.fn((botId: string) => Promise.resolve(botId === 'bot-1' || botId === 'thread-1')),
        listBots: vi.fn(() => Promise.resolve([makeBot()])),
        sendOwnerMessage: vi.fn((botId: string, text: string, author?: string) => {
            sendCalls.push({ botId, text, author });
            nextSequence += 1;
            const userMessage = makeMessage(`m-${String(nextSequence)}`, nextSequence, 'user', { kind: 'text', text });

            storedMessages.push(userMessage);

            return Promise.resolve(userMessage);
        }),
        subscribe: vi.fn((_botId: string, listener: (event: ChatEvent) => void) => {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        }),
        readTurnState: vi.fn((botId: string) => ({
            type: 'turn' as const,
            botId,
            isRunning,
        })),
        listMessages: vi.fn(() => Promise.resolve([...storedMessages])),
    };

    return {
        adapter,
        emit,
        setRunning: (running: boolean) => {
            isRunning = running;
        },
        storedMessages,
        sendCalls,
    };
}

describe('VoiceCallBotBridge', () => {
    it('resolves bot identity for both main bot and side threads', async () => {
        const fake = createFakeChat();
        const bridge = new VoiceCallBotBridge({ chat: fake.adapter });

        expect(await bridge.getBotIdentity('bot-1'))
            .toEqual({ botId: 'bot-1', botName: 'Atlas', botTitle: 'Research assistant' });
        expect(await bridge.getBotIdentity('thread-1'))
            .toEqual({ botId: 'thread-1', botName: 'Atlas', botTitle: 'Research assistant' });
        expect(await bridge.getBotIdentity('missing'))
            .toBeUndefined();
    });

    it('forwards spoken requests through sendOwnerMessage and returns the completed bot reply', async () => {
        const fake = createFakeChat();
        const bridge = new VoiceCallBotBridge({ chat: fake.adapter, turnWaitTimeoutMs: 500 });
        const controller = new AbortController();

        const askPromise = bridge.askBot('bot-1', 'Check my inbox summary', 'Mateus', controller.signal);

        await vi.waitFor(() => {
            expect(fake.sendCalls)
                .toHaveLength(1);
        });

        expect(fake.sendCalls[0])
            .toEqual({ botId: 'bot-1', text: 'Check my inbox summary', author: 'Mateus' });

        fake.setRunning(true);
        fake.emit({ type: 'turn', botId: 'bot-1', isRunning: true });
        fake.emit({
            type: 'message',
            message: makeMessage('m-reply', 12, 'assistant', { kind: 'text', text: 'You have 2 unread emails.' }),
        });
        fake.setRunning(false);
        fake.emit({ type: 'turn', botId: 'bot-1', isRunning: false });

        expect(await askPromise)
            .toEqual({ status: 'completed', reply: 'You have 2 unread emails.' });
    });

    it('returns approval_required immediately when the bot posts an approval card', async () => {
        const fake = createFakeChat();
        const bridge = new VoiceCallBotBridge({ chat: fake.adapter, turnWaitTimeoutMs: 500 });
        const controller = new AbortController();

        const askPromise = bridge.askBot('bot-1', 'Delete old draft', undefined, controller.signal);

        await vi.waitFor(() => {
            expect(fake.sendCalls)
                .toHaveLength(1);
        });

        fake.setRunning(true);
        fake.emit({ type: 'turn', botId: 'bot-1', isRunning: true });
        fake.emit({
            type: 'message',
            message: makeMessage('m-approval', 12, 'assistant', {
                kind: 'choice',
                prompt: 'The bot wants your approval. Delete draft email.',
                options: [
                    { id: 'approve', label: 'Approve' },
                    { id: 'deny', label: 'Deny' },
                ],
                isApproval: true,
            }),
        });

        const result = await askPromise;

        expect(result.status)
            .toBe('approval_required');

        if (result.status === 'approval_required') {
            expect(result.summary)
                .toContain('Delete draft email');
            expect(result.message)
                .toContain('never be granted by voice');
        }
    });

    it('returns in_progress on timeout and reports final output via checkBotStatus', async () => {
        const fake = createFakeChat();
        const bridge = new VoiceCallBotBridge({ chat: fake.adapter, turnWaitTimeoutMs: 30 });
        const controller = new AbortController();

        fake.setRunning(true);

        const result = await bridge.askBot('bot-1', 'Run long analysis', undefined, controller.signal);

        expect(result.status)
            .toBe('in_progress');

        fake.storedMessages.push(makeMessage('m-done', 15, 'assistant', { kind: 'text', text: 'Analysis finished: revenue grew 12%.' }));
        fake.setRunning(false);

        const status = await bridge.checkBotStatus('bot-1');

        expect(status)
            .toEqual({ status: 'completed', reply: 'Analysis finished: revenue grew 12%.' });
        expect(fake.adapter.listMessages)
            .toHaveBeenCalledWith('bot-1', expect.objectContaining({ excludeToolActivity: true }));
    });

    it('ignores a prior turn finishing while sendOwnerMessage is still saving the new request', async () => {
        const fake = createFakeChat();
        const originalSend = fake.adapter.sendOwnerMessage;

        fake.adapter.sendOwnerMessage = vi.fn(async (botId: string, text: string, author?: string) => {
            // Simulate Turn 1 finishing before Turn 2's user message is saved.
            fake.emit({
                type: 'message',
                message: makeMessage('m-old-reply', 9, 'assistant', { kind: 'text', text: 'Old turn reply' }),
            });
            fake.emit({ type: 'turn', botId, isRunning: false });

            return originalSend(botId, text, author);
        });

        const bridge = new VoiceCallBotBridge({ chat: fake.adapter, turnWaitTimeoutMs: 500 });
        const askPromise = bridge.askBot('bot-1', 'New voice question', undefined, new AbortController().signal);

        await vi.waitFor(() => {
            expect(fake.sendCalls)
                .toHaveLength(1);
        });

        fake.setRunning(true);
        fake.emit({ type: 'turn', botId: 'bot-1', isRunning: true });
        fake.emit({
            type: 'message',
            message: makeMessage('m-new-reply', 12, 'assistant', { kind: 'text', text: 'Fresh answer for Turn 2' }),
        });
        fake.setRunning(false);
        fake.emit({ type: 'turn', botId: 'bot-1', isRunning: false });

        expect(await askPromise)
            .toEqual({ status: 'completed', reply: 'Fresh answer for Turn 2' });
    });
});
