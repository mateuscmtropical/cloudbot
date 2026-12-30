// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BotProviderSummary, ProviderChoiceSummary, ProviderStreamSnapshotEvent, ProviderStreamUpdateEvent } from '../../shared/providerTypes.ts';
import { disconnectProvider, getBotProvider, getProviderUsage, getWorkSettings, listProviders, renameProviderAccount, savePermissionMode, saveProviderModel, startProviderConnect, streamProviderUsage, streamProviders, switchBotProvider } from '../apiClient.ts';
import { ProviderPicker } from './ProviderPicker.tsx';

vi.mock('../apiClient.ts', () => ({
    disconnectProvider: vi.fn(),
    getBotProvider: vi.fn(),
    getWorkSettings: vi.fn(),
    getProviderUsage: vi.fn(),
    streamProviderUsage: vi.fn(),
    listProviders: vi.fn(),
    streamProviders: vi.fn(),
    renameProviderAccount: vi.fn(),
    startProviderConnect: vi.fn(),
    switchBotProvider: vi.fn(),
    saveProviderModel: vi.fn(),
    savePermissionMode: vi.fn(),
}));

const CLAUDE_SUMMARY: BotProviderSummary = {
    provider: 'claude',
    label: 'Claude',
    model: 'sonnet',
    modelOptions: [],
    selectedModel: null,
    selectedEffort: null,
    effortOptions: [],
    permissionMode: 'auto',
};

const CHATGPT_SUMMARY: BotProviderSummary = {
    provider: 'chatgpt',
    label: 'ChatGPT',
    model: 'gpt-6-luna',
    modelOptions: [
        { id: 'gpt-6-luna', label: 'GPT-6 Luna', efforts: ['low', 'medium'] },
        { id: 'gpt-6-astra', label: 'GPT-6 Astra', efforts: ['high'] },
    ],
    selectedModel: 'gpt-6-luna',
    selectedEffort: 'low',
    effortOptions: ['low', 'medium'],
    permissionMode: 'auto',
};

const PROVIDERS: ProviderChoiceSummary[] = [
    { id: 'claude', label: 'Claude', isConnected: true },
    { id: 'gemini', label: 'Gemini', isConnected: true },
    { id: 'chatgpt', label: 'ChatGPT', isConnected: false },
];

function mockImmediateProviderStream(rows: ProviderChoiceSummary[]): void {
    vi.mocked(streamProviders)
        .mockImplementation((handlers) => {
            queueMicrotask(() => {
                handlers.onSnapshot({ providers: rows, pendingIds: [] });
                handlers.onDone();
            });

            return () => undefined;
        });
}

function renderPicker(onOpenSetupChat: (setupBotId: string) => void = () => {}, onClose: () => void = () => {}): void {
    render(<ProviderPicker botId="bot-1" isOpen={true} onOpenSetupChat={onOpenSetupChat} onClose={onClose} />);
}

async function expandProviderSection(): Promise<HTMLElement> {
    const toggle = await screen.findByRole('button', { name: /^Provider\b/ });

    if (toggle.getAttribute('aria-expanded') !== 'true') {
        fireEvent.click(toggle);
    }

    return toggle;
}

async function expandAvailableSection(): Promise<void> {
    await expandProviderSection();

    const toggle = await screen.findByRole('button', { name: /Available to connect/ });

    if (toggle.getAttribute('aria-expanded') !== 'true') {
        fireEvent.click(toggle);
    }
}

async function expandProviderGroup(brandName: string): Promise<HTMLElement> {
    await expandProviderSection();

    const toggle = await screen.findByRole('button', { name: new RegExp(`^${brandName}\\b`) });

    if (toggle.getAttribute('aria-expanded') !== 'true') {
        fireEvent.click(toggle);
    }

    return toggle;
}

describe('ProviderPicker', () => {
    beforeEach(() => {
        vi.mocked(getBotProvider)
            .mockResolvedValue(CLAUDE_SUMMARY);
        vi.mocked(listProviders)
            .mockResolvedValue(PROVIDERS);
        mockImmediateProviderStream(PROVIDERS);
        vi.mocked(getWorkSettings)
            .mockResolvedValue([]);
        vi.mocked(getProviderUsage)
            .mockResolvedValue([]);
        vi.mocked(streamProviderUsage)
            .mockImplementation((handlers) => {
                queueMicrotask(() => {
                    handlers.onPlan({ providers: [] });
                    handlers.onDone();
                });

                return () => undefined;
            });
    });

    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
        vi.resetAllMocks();
    });

    it('shows direct select, rename, add account and disconnect icon controls for single-account providers without an accordion', async () => {
        const confirm = vi.fn<() => boolean>()
            .mockReturnValueOnce(false)
            .mockReturnValueOnce(true);

        vi.stubGlobal('confirm', confirm);
        vi.mocked(disconnectProvider)
            .mockResolvedValue({ ok: true });
        vi.mocked(renameProviderAccount)
            .mockResolvedValue({ id: 'claude', accountLabel: 'Personal', label: 'Claude (Personal)', isConnected: true });
        renderPicker();
        await expandProviderSection();

        // Single-account providers render directly without a collapsible accordion or Manage tray.
        expect(screen.queryByRole('button', { name: 'Manage Claude' }))
            .toBeNull();
        expect(screen.queryByText('1 account'))
            .toBeNull();

        const claudeRow = await screen.findByRole('button', { name: 'Claude sonnet' });
        const geminiRow = screen.getByRole('button', { name: 'Gemini' });
        const renameButton = screen.getByRole('button', { name: 'Rename Claude' });
        const addButton = screen.getByRole('button', { name: 'Add account for Claude' });
        const disconnectButton = screen.getByRole('button', { name: 'Disconnect Claude' });

        expect(claudeRow.getAttribute('aria-pressed'))
            .toBe('true');
        expect(geminiRow.getAttribute('aria-pressed'))
            .toBe('false');
        expect(renameButton.className)
            .toContain('provider-icon-btn');
        expect(addButton.className)
            .toContain('provider-icon-btn');
        expect(disconnectButton.className)
            .toContain('is-danger');

        // Clicking Rename opens the inline rename form directly and saves.
        fireEvent.click(renameButton);
        fireEvent.change(screen.getByLabelText('Account name for Claude'), { target: { value: 'Personal' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));

        await waitFor(() => {
            expect(renameProviderAccount)
                .toHaveBeenCalledWith('claude', 'Personal');
        });

        const disconnectAfterRename = await screen.findByRole('button', { name: 'Disconnect Claude (Personal)' });

        // Clicking Add account opens the inline form without toggling or switching providers.
        fireEvent.click(addButton);
        expect(screen.getByLabelText('New Claude account name'))
            .toBeTruthy();

        fireEvent.click(disconnectAfterRename);
        expect(disconnectProvider)
            .not.toHaveBeenCalled();

        vi.mocked(getBotProvider)
            .mockResolvedValue({ ...CLAUDE_SUMMARY, accountLabel: 'Personal', label: 'Claude (Personal)' });
        mockImmediateProviderStream(PROVIDERS.map(row => ({ ...row, isConnected: false })));
        fireEvent.click(disconnectAfterRename);
        expect(await screen.findByRole('button', { name: 'Connect Claude' }))
            .toBeTruthy();
        expect(screen.getByText(/Claude \(Personal\) is disconnected/))
            .toBeTruthy();
        expect(disconnectProvider)
            .toHaveBeenCalledWith('claude');
    });

    it('starts with the Provider section and Available to connect collapsed, and expands each on click', async () => {
        renderPicker();

        const sectionToggle = await screen.findByRole('button', { name: /Provider Claude · sonnet/ });

        expect(sectionToggle.getAttribute('aria-expanded'))
            .toBe('false');
        expect(screen.queryByRole('group', { name: 'Connected providers' }))
            .toBeNull();
        expect(screen.queryByRole('group', { name: 'Available to connect' }))
            .toBeNull();
        expect(screen.getByRole('combobox', { name: 'Permissions' }))
            .toBeTruthy();

        fireEvent.click(sectionToggle);
        expect(sectionToggle.getAttribute('aria-expanded'))
            .toBe('true');

        // Single-account providers are immediately selectable once Provider opens.
        expect(await screen.findByRole('button', { name: 'Claude sonnet' }))
            .toBeTruthy();
        expect(screen.getByRole('button', { name: 'Gemini' }))
            .toBeTruthy();

        // Available to connect starts collapsed when connected providers exist.
        const availableToggle = screen.getByRole('button', { name: /Available to connect 1/ });

        expect(availableToggle.getAttribute('aria-expanded'))
            .toBe('false');
        expect(screen.queryByRole('button', { name: 'Connect ChatGPT' }))
            .toBeNull();

        fireEvent.click(availableToggle);
        expect(availableToggle.getAttribute('aria-expanded'))
            .toBe('true');
        expect(screen.getByRole('button', { name: 'Connect ChatGPT' }))
            .toBeTruthy();

        fireEvent.click(sectionToggle);
        expect(sectionToggle.getAttribute('aria-expanded'))
            .toBe('false');
        expect(screen.queryByRole('group', { name: 'Connected providers' }))
            .toBeNull();
    });

    it('streams providers progressively as each check resolves instead of blocking on all providers', async () => {
        let captureHandlers: {
            onSnapshot: (snapshot: ProviderStreamSnapshotEvent) => void;
            onUpdate: (update: ProviderStreamUpdateEvent) => void;
            onDone: () => void;
            onError: () => void;
        } | undefined;

        vi.mocked(streamProviders)
            .mockImplementation((handlers) => {
                captureHandlers = handlers;

                return () => undefined;
            });

        renderPicker();
        await expandProviderSection();

        expect(screen.getByText('Loading...'))
            .toBeTruthy();

        act(() => {
            captureHandlers?.onSnapshot({
                providers: [
                    { id: 'claude', label: 'Claude', isConnected: true },
                    { id: 'gemini', label: 'Gemini', isConnected: false },
                    { id: 'chatgpt', label: 'ChatGPT', isConnected: false },
                ],
                pendingIds: ['gemini', 'chatgpt'],
            });
        });

        // Claude shows immediately while the remaining providers are still checking.
        expect(screen.getByRole('button', { name: 'Claude sonnet' }))
            .toBeTruthy();
        expect(screen.getByText('Checking other providers...'))
            .toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Gemini' }))
            .toBeNull();

        act(() => {
            captureHandlers?.onUpdate({ id: 'gemini', isConnected: true });
        });

        expect(screen.getByRole('button', { name: 'Gemini' }))
            .toBeTruthy();
        expect(screen.getByText('Checking other providers...'))
            .toBeTruthy();

        act(() => {
            captureHandlers?.onUpdate({ id: 'chatgpt', isConnected: false });
            captureHandlers?.onDone();
        });

        expect(screen.queryByText('Checking other providers...'))
            .toBeNull();
        expect(screen.getByRole('button', { name: /Available to connect 1/ }))
            .toBeTruthy();
    });

    it('saves the permission choice and warns about YOLO', async () => {
        vi.mocked(savePermissionMode)
            .mockResolvedValue({ ...CLAUDE_SUMMARY, permissionMode: 'yolo' });

        renderPicker();

        fireEvent.change(await screen.findByRole('combobox', { name: 'Permissions' }), { target: { value: 'yolo' } });

        expect(await screen.findByText(/You take that risk/))
            .toBeTruthy();
        expect(savePermissionMode)
            .toHaveBeenCalledWith('bot-1', 'yolo');
    });

    it('takes the permission choice back when the server refuses it', async () => {
        vi.mocked(savePermissionMode)
            .mockRejectedValue(new Error('refused'));

        renderPicker();

        const select = await screen.findByRole<HTMLSelectElement>('combobox', { name: 'Permissions' });

        fireEvent.change(select, { target: { value: 'yolo' } });

        expect(await screen.findByText('The permissions could not be changed.'))
            .toBeTruthy();
        expect(select.value)
            .toBe('auto');
        expect(screen.queryByText(/You take that risk/))
            .toBeNull();
    });

    it('says so when the settings cannot be read', async () => {
        vi.mocked(getBotProvider)
            .mockRejectedValue(new Error('offline'));

        renderPicker();

        expect(await screen.findByText('The settings could not be loaded.'))
            .toBeTruthy();
    });

    it('lists the providers, marks the one in use and offers Connect for the others', async () => {
        renderPicker();

        await expandAvailableSection();
        const current = await screen.findByRole('button', { name: 'Claude sonnet' });
        const other = screen.getByRole('button', { name: 'Gemini' });

        expect(current.getAttribute('aria-pressed'))
            .toBe('true');
        expect(other.getAttribute('aria-pressed'))
            .toBe('false');
        expect(screen.getByRole('button', { name: 'Connect ChatGPT' }))
            .toBeTruthy();
    });

    it('switches the bot to the provider the owner picks and keeps the panel open', async () => {
        vi.mocked(switchBotProvider)
            .mockResolvedValue({ ...CLAUDE_SUMMARY, provider: 'gemini', label: 'Gemini', model: null });
        const onClose = vi.fn();

        renderPicker(() => {}, onClose);

        await expandProviderSection();
        fireEvent.click(await screen.findByRole('button', { name: 'Gemini' }));

        expect(screen.getByRole('button', { name: 'Gemini' })
            .getAttribute('aria-pressed'))
            .toBe('true');
        await waitFor(() => {
            expect(switchBotProvider)
                .toHaveBeenCalledWith('bot-1', 'gemini');
        });
        expect(onClose)
            .not.toHaveBeenCalled();
    });

    it('reports a provider change once the server saved it, and a refused one not at all', async () => {
        vi.mocked(switchBotProvider)
            .mockRejectedValueOnce(new Error('down'))
            .mockResolvedValueOnce({ ...CLAUDE_SUMMARY, provider: 'gemini', label: 'Gemini', model: null });
        const onProviderChanged = vi.fn();

        render(<ProviderPicker botId="bot-1" isOpen={true} onOpenSetupChat={vi.fn()} onProviderChanged={onProviderChanged} onClose={vi.fn()} />);

        await expandProviderSection();
        fireEvent.click(await screen.findByRole('button', { name: 'Gemini' }));
        await screen.findByText('The provider could not be changed.');
        expect(onProviderChanged)
            .not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('button', { name: 'Gemini' }));
        await waitFor(() => {
            expect(onProviderChanged)
                .toHaveBeenCalledTimes(1);
        });
    });

    it('does nothing when the owner taps the provider in use', async () => {
        renderPicker();

        await expandProviderSection();
        fireEvent.click(await screen.findByRole('button', { name: 'Claude sonnet' }));

        expect(switchBotProvider)
            .not.toHaveBeenCalled();
    });

    it('opens the setup chat and closes the panel when the owner connects a provider', async () => {
        vi.mocked(startProviderConnect)
            .mockResolvedValue({ botId: 'setup-bot' });
        const onOpenSetupChat = vi.fn();
        const onClose = vi.fn();

        renderPicker(onOpenSetupChat, onClose);

        await expandAvailableSection();
        fireEvent.click(await screen.findByRole('button', { name: 'Connect ChatGPT' }));

        await waitFor(() => {
            expect(onOpenSetupChat)
                .toHaveBeenCalledWith('setup-bot');
        });
        expect(startProviderConnect)
            .toHaveBeenCalledWith('chatgpt');
        expect(onClose)
            .toHaveBeenCalledOnce();
    });

    it('offers the models and efforts a Claude summary lists', async () => {
        vi.mocked(getBotProvider)
            .mockResolvedValue({
                ...CLAUDE_SUMMARY,
                modelOptions: [{ id: 'sonnet', label: 'Sonnet', efforts: ['low', 'max'] }, { id: 'haiku', label: 'Haiku', efforts: ['low', 'max'] }],
                effortOptions: ['low', 'max'],
            });

        renderPicker();

        expect(await screen.findByRole('combobox', { name: 'Model' }))
            .toBeTruthy();
        expect(screen.getByRole('combobox', { name: 'Effort' }))
            .toBeTruthy();
    });

    it('renders available providers with an outlined Connect button and no radio circle', async () => {
        vi.mocked(startProviderConnect)
            .mockResolvedValue({ botId: 'setup-bot' });

        renderPicker();

        await expandAvailableSection();
        const availableGroup = await screen.findByRole('group', { name: 'Available to connect' });
        const connectButton = within(availableGroup)
            .getByRole('button', { name: 'Connect ChatGPT' });

        expect(connectButton.className)
            .toContain('provider-connect-btn');
        expect(availableGroup.querySelector('.provider-radio'))
            .toBeNull();

        fireEvent.click(connectButton);

        expect(startProviderConnect)
            .toHaveBeenCalledWith('chatgpt');
    });

    it('groups multiple accounts under an expandable provider card, and switches, renames, adds and disconnects one account', async () => {
        const multiProviders: ProviderChoiceSummary[] = [
            { id: 'claude', baseProvider: 'claude', accountLabel: 'Personal', label: 'Claude (Personal)', isConnected: true },
            { id: 'claude--work', baseProvider: 'claude', accountLabel: 'Work', isAdditionalAccount: true, label: 'Claude (Work)', isConnected: true },
            { id: 'chatgpt', baseProvider: 'chatgpt', label: 'ChatGPT', isConnected: false },
        ];
        const confirm = vi.fn<() => boolean>()
            .mockReturnValue(true);

        vi.stubGlobal('confirm', confirm);
        mockImmediateProviderStream(multiProviders);
        vi.mocked(getBotProvider)
            .mockResolvedValue({ ...CLAUDE_SUMMARY, accountLabel: 'Personal', label: 'Claude (Personal)' });
        vi.mocked(switchBotProvider)
            .mockResolvedValue({ ...CLAUDE_SUMMARY, provider: 'claude--work', baseProvider: 'claude', accountLabel: 'Work', label: 'Claude (Work)', model: null });
        vi.mocked(renameProviderAccount)
            .mockResolvedValue({ id: 'claude--work', baseProvider: 'claude', accountLabel: 'Team', isAdditionalAccount: true, label: 'Claude (Team)', isConnected: true });
        vi.mocked(startProviderConnect)
            .mockResolvedValue({ botId: 'setup-bot', accountId: 'claude--lab' });
        vi.mocked(disconnectProvider)
            .mockResolvedValue({ ok: true });

        const onOpenSetupChat = vi.fn();

        renderPicker(onOpenSetupChat);

        expect(await screen.findByText('Claude (Personal) · sonnet'))
            .toBeTruthy();
        await expandProviderSection();
        expect(await screen.findByText('2 accounts'))
            .toBeTruthy();
        expect(screen.getByText('Personal · sonnet'))
            .toBeTruthy();
        await expandProviderGroup('Claude');

        expect(screen.queryByRole('button', { name: 'Manage Claude (Work)' }))
            .toBeNull();

        fireEvent.click(screen.getByRole('button', { name: 'Claude (Work)' }));
        await waitFor(() => {
            expect(switchBotProvider)
                .toHaveBeenCalledWith('bot-1', 'claude--work');
        });

        fireEvent.click(screen.getByRole('button', { name: 'Rename Claude (Work)' }));
        fireEvent.change(screen.getByLabelText('Account name for Claude (Work)'), { target: { value: 'Team' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));

        await waitFor(() => {
            expect(renameProviderAccount)
                .toHaveBeenCalledWith('claude--work', 'Team');
        });
        expect(await screen.findByRole('button', { name: 'Claude (Team)' }))
            .toBeTruthy();

        fireEvent.click(screen.getByRole('button', { name: 'Add account for Claude' }));
        fireEvent.change(screen.getByLabelText('New Claude account name'), { target: { value: 'Lab' } });
        fireEvent.click(within(screen.getByRole('group', { name: 'Connected providers' }))
            .getByRole('button', { name: 'Connect' }));

        await waitFor(() => {
            expect(startProviderConnect)
                .toHaveBeenCalledWith('claude', { addAccount: true, accountLabel: 'Lab' });
        });
        expect(onOpenSetupChat)
            .toHaveBeenCalledWith('setup-bot');

        mockImmediateProviderStream([multiProviders[0]!, multiProviders[2]!]);
        fireEvent.click(screen.getByRole('button', { name: 'Disconnect Claude (Team)' }));
        await waitFor(() => {
            expect(disconnectProvider)
                .toHaveBeenCalledWith('claude--work');
        });
        expect(screen.queryByRole('button', { name: 'Claude (Team)' }))
            .toBeNull();
        expect(await screen.findByRole('button', { name: /^Claude \(Personal\)/ }))
            .toBeTruthy();
    });

    it('marks the old provider again when the change is refused', async () => {
        vi.mocked(switchBotProvider)
            .mockRejectedValue(new Error('refused'));

        renderPicker();

        await expandProviderSection();
        fireEvent.click(await screen.findByRole('button', { name: 'Gemini' }));

        expect(await screen.findByText('The provider could not be changed.'))
            .toBeTruthy();
        expect(screen.getByRole('button', { name: 'Claude sonnet' })
            .getAttribute('aria-pressed'))
            .toBe('true');
    });

    it('saves the effort as soon as it changes', async () => {
        mockImmediateProviderStream(PROVIDERS.map(row => ({ ...row, isConnected: true })));
        vi.mocked(getBotProvider)
            .mockResolvedValue(CHATGPT_SUMMARY);
        vi.mocked(saveProviderModel)
            .mockResolvedValue({ ...CHATGPT_SUMMARY, selectedEffort: 'medium' });

        renderPicker();
        fireEvent.change(await screen.findByRole('combobox', { name: 'Effort' }), { target: { value: 'medium' } });

        await waitFor(() => {
            expect(saveProviderModel)
                .toHaveBeenCalledWith('bot-1', 'gpt-6-luna', 'medium');
        });
        expect(screen.queryByRole('button', { name: 'Save model' }))
            .toBeNull();
    });

    it('drops an effort the new model does not offer', async () => {
        mockImmediateProviderStream(PROVIDERS.map(row => ({ ...row, isConnected: true })));
        vi.mocked(getBotProvider)
            .mockResolvedValue(CHATGPT_SUMMARY);
        vi.mocked(saveProviderModel)
            .mockResolvedValue({ ...CHATGPT_SUMMARY, selectedModel: 'gpt-6-astra', selectedEffort: null });

        renderPicker();
        fireEvent.change(await screen.findByRole('combobox', { name: 'Model' }), { target: { value: 'gpt-6-astra' } });

        await waitFor(() => {
            expect(saveProviderModel)
                .toHaveBeenCalledWith('bot-1', 'gpt-6-astra', null);
        });
    });

    it('reads when the bot shows and when the panel opens, not when a message arrives or it closes', async () => {
        const view = render(<ProviderPicker botId="bot-1" isOpen={false} onOpenSetupChat={() => {}} onClose={() => {}} />);

        await screen.findByRole('button', { name: /Provider Claude · sonnet/ });
        expect(getBotProvider)
            .toHaveBeenCalledTimes(1);

        view.rerender(<ProviderPicker botId="bot-1" isOpen={false} onOpenSetupChat={() => {}} onClose={() => {}} />);
        expect(getBotProvider)
            .toHaveBeenCalledTimes(1);

        view.rerender(<ProviderPicker botId="bot-1" isOpen={true} onOpenSetupChat={() => {}} onClose={() => {}} />);
        expect(getBotProvider)
            .toHaveBeenCalledTimes(2);

        view.rerender(<ProviderPicker botId="bot-1" isOpen={false} onOpenSetupChat={() => {}} onClose={() => {}} />);
        expect(getBotProvider)
            .toHaveBeenCalledTimes(2);
    });

    it('shows the real answering model and effort beside the chosen ones when a live session differs', async () => {
        vi.mocked(getBotProvider)
            .mockResolvedValue({
                ...CLAUDE_SUMMARY,
                selectedModel: 'sonnet',
                selectedEffort: 'medium',
                modelOptions: [
                    { id: 'opus', label: 'Opus', efforts: ['low', 'medium', 'high'] },
                    { id: 'sonnet', label: 'Sonnet', efforts: ['low', 'medium', 'high'] },
                ],
                effortOptions: ['low', 'medium', 'high'],
                liveRuntime: {
                    model: 'claude-opus-5-6',
                    effort: 'low',
                    note: 'Takes effect when the current session and its background work finish.',
                },
            });

        renderPicker();

        const status = await screen.findByRole('status');

        expect(status.textContent)
            .toContain('Answering now: claude-opus-5-6 · low');
        expect(status.textContent)
            .toContain('Takes effect when the current session and its background work finish.');
    });

    it('uses the same real short model and effort in the active provider usage card of the sheet', async () => {
        vi.mocked(getBotProvider)
            .mockResolvedValue({
                ...CLAUDE_SUMMARY,
                selectedModel: 'sonnet',
                selectedEffort: 'medium',
                liveRuntime: {
                    model: 'claude-opus-5-6',
                    effort: 'low',
                    note: 'Takes effect when the current session and its background work finish.',
                },
            });
        vi.mocked(streamProviderUsage)
            .mockImplementation((handlers) => {
                queueMicrotask(() => {
                    handlers.onPlan({ providers: [{ provider: 'claude', label: 'Claude' }] });
                    handlers.onUsage({ provider: 'claude', label: 'Claude', hasSource: true, windows: [{ label: 'Session', usedPercent: 70, resetsAt: null, resetsText: null }] });
                    handlers.onDone();
                });

                return () => undefined;
            });

        renderPicker();

        expect(await screen.findByRole('heading', { level: 4, name: 'Claude Opus low' }))
            .toBeTruthy();
    });
});
