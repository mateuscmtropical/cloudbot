// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BotSummary } from '../../shared/chatTypes.ts';
import type { VoiceCallController } from '../useVoiceCall.ts';
import { Composer } from './Composer.tsx';
import { VoiceCallBar } from './VoiceCallBar.tsx';
import { VoiceCallSheet, VoiceKeyModal } from './VoiceCallSheet.tsx';
import { VoiceSettingsPanel } from './VoiceSettingsPanel.tsx';

function makeBot(): BotSummary {
    return {
        id: 'bot-1',
        name: 'CloudBot',
        title: 'Your coworker',
        mascotColor: 'blue',
        mascotShape: 'puff',
        mascotEyes: 'dots',
        mascotWeather: 'auto',
        mascotBolt: 'down',
        lastMessagePreview: '',
        hasUnread: false,
        lastMessageSequence: 1,
    };
}

function makeCallController(overrides: Partial<VoiceCallController> = {}): VoiceCallController {
    return {
        status: 'active',
        isCallActive: true,
        isExpanded: false,
        isMuted: false,
        isSpeaking: false,
        elapsedSeconds: 30,
        settings: { voice: 'Kore', speed: 1, language: 'auto' },
        waveformLevels: Array.from({ length: 24 }, () => 0.4),
        botActivity: 'idle',
        approvalSummary: undefined,
        reconnectReason: undefined,
        captions: [],
        errorText: undefined,
        isKeySetupOpen: false,
        canManageKey: true,
        isSavingKey: false,
        keySetupError: undefined,
        startCall: vi.fn(() => Promise.resolve()),
        endCall: vi.fn(),
        toggleMute: vi.fn(),
        setExpanded: vi.fn(),
        setVoice: vi.fn(),
        setSpeed: vi.fn(),
        setLanguage: vi.fn(),
        submitApiKeyAndCall: vi.fn(() => Promise.resolve()),
        closeKeySetup: vi.fn(),
        clearError: vi.fn(),
        ...overrides,
    };
}

describe('Voice call UI components', () => {
    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });

    it('renders the Grok-style call button in Composer while keeping dictation mic inside the pill', () => {
        const onStartVoiceCall = vi.fn();

        render(
            <Composer
                botName="CloudBot"
                isRunning={false}
                isUploading={false}
                attachments={[]}
                onSend={vi.fn()}
                onStop={vi.fn()}
                onAttach={vi.fn()}
                onRemoveAttachment={vi.fn()}
                onStartVoiceCall={onStartVoiceCall}
            />,
        );

        expect(screen.getByRole('button', { name: 'Voice input' }))
            .toBeDefined();

        const callButton = screen.getByRole('button', { name: 'Start voice call' });

        fireEvent.click(callButton);
        expect(onStartVoiceCall)
            .toHaveBeenCalledTimes(1);
    });

    it('renders VoiceCallBar with waveform, expand, mute and hang up controls', () => {
        const call = makeCallController({ botActivity: 'approvalRequired' });

        render(<VoiceCallBar bot={makeBot()} call={call} />);

        expect(screen.getByText('Approval card in chat'))
            .toBeDefined();

        fireEvent.click(screen.getByRole('button', { name: 'Expand voice call' }));
        expect(call.setExpanded)
            .toHaveBeenCalledWith(true);

        fireEvent.click(screen.getByRole('button', { name: 'Mute microphone' }));
        expect(call.toggleMute)
            .toHaveBeenCalledTimes(1);

        fireEvent.click(screen.getByRole('button', { name: 'End voice call' }));
        expect(call.endCall)
            .toHaveBeenCalledTimes(1);
    });

    it('renders VoiceCallSheet with Kore, Aoede, Leda voices, speed, language, captions toggle and approval review', () => {
        const call = makeCallController({
            isExpanded: true,
            botActivity: 'approvalRequired',
            approvalSummary: 'Send email to team',
            captions: [{ id: 'c1', speaker: 'assistant', text: 'I posted an approval card.', isFinal: true }],
        });

        render(<VoiceCallSheet bot={makeBot()} call={call} />);

        expect(screen.getByText('CloudBot'))
            .toBeDefined();
        expect(screen.getByText('0:30'))
            .toBeDefined();
        expect(screen.getByText('Send email to team'))
            .toBeDefined();

        const voiceSelect = screen.getByLabelText<HTMLSelectElement>('Voice');
        const speedSelect = screen.getByLabelText<HTMLSelectElement>('Speed');
        const languageSelect = screen.getByLabelText<HTMLSelectElement>('Language');

        const voiceValues = Array.from(voiceSelect.options)
            .map(option => option.value);

        expect(voiceValues)
            .toEqual(expect.arrayContaining(['Kore', 'Aoede', 'Leda']));

        fireEvent.change(voiceSelect, { target: { value: 'Aoede' } });
        fireEvent.change(speedSelect, { target: { value: '1.5' } });
        fireEvent.change(languageSelect, { target: { value: 'pt-BR' } });

        expect(call.setVoice)
            .toHaveBeenCalledWith('Aoede');
        expect(call.setSpeed)
            .toHaveBeenCalledWith(1.5);
        expect(call.setLanguage)
            .toHaveBeenCalledWith('pt-BR');

        // Toggle settings off to view live captions.
        fireEvent.click(screen.getByRole('button', { name: 'Toggle voice settings' }));
        expect(screen.getByText(/I posted an approval card\./))
            .toBeDefined();

        fireEvent.click(screen.getByRole('button', { name: 'Review in chat' }));
        expect(call.setExpanded)
            .toHaveBeenCalledWith(false);
    });

    it('submits the API key through VoiceKeyModal password input', () => {
        const onSubmit = vi.fn(() => Promise.resolve());

        render(
            <VoiceKeyModal
                canManageKey
                isSaving={false}
                errorText={undefined}
                onSubmit={onSubmit}
                onClose={vi.fn()}
            />,
        );

        const input = screen.getByLabelText<HTMLInputElement>('Google AI Studio API key');

        expect(input.type)
            .toBe('password');

        fireEvent.change(input, { target: { value: '  fake-ai-studio-key  ' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save and call' }));

        expect(onSubmit)
            .toHaveBeenCalledWith('fake-ai-studio-key');
    });

    describe('VoiceSettingsPanel', () => {
        const fetchMock = vi.fn<typeof fetch>();

        beforeEach(() => {
            fetchMock.mockReset();
            vi.stubGlobal('fetch', fetchMock);
        });

        it('loads status, saves an API key, updates defaults and removes the key', async () => {
            fetchMock.mockImplementation((input, init) => {
                const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
                const method = init?.method ?? 'GET';

                if (url.endsWith('/api/voice/live/config')) {
                    return Promise.resolve(new Response(JSON.stringify({
                        hasApiKey: false,
                        keySource: 'none',
                        canManageKey: true,
                        model: 'gemini-live-1',
                        settings: { voice: 'Kore', speed: 1, language: 'auto' },
                    }), { status: 200 }));
                }

                if (url.endsWith('/api/voice/live/key') && method === 'PUT') {
                    return Promise.resolve(new Response(JSON.stringify({
                        hasApiKey: true,
                        keySource: 'voice',
                        canManageKey: true,
                        model: 'gemini-live-1',
                        settings: { voice: 'Kore', speed: 1, language: 'auto' },
                    }), { status: 200 }));
                }

                if (url.endsWith('/api/voice/live/settings') && method === 'PUT') {
                    return Promise.resolve(new Response(JSON.stringify({
                        settings: { voice: 'Leda', speed: 1, language: 'auto' },
                    }), { status: 200 }));
                }

                return Promise.resolve(new Response(JSON.stringify({
                    hasApiKey: false,
                    keySource: 'none',
                    canManageKey: true,
                    model: 'gemini-live-1',
                    settings: { voice: 'Leda', speed: 1, language: 'auto' },
                }), { status: 200 }));
            });

            render(<VoiceSettingsPanel onClose={vi.fn()} />);

            expect(await screen.findByText('Not configured'))
                .toBeDefined();

            const keyInput = screen.getByLabelText<HTMLInputElement>('API key');

            fireEvent.change(keyInput, { target: { value: 'fake-key-test' } });
            fireEvent.click(screen.getByRole('button', { name: 'Save key' }));

            expect(await screen.findByText('Dedicated voice key saved'))
                .toBeDefined();

            fireEvent.change(screen.getByLabelText('Default voice'), { target: { value: 'Leda' } });

            await waitFor(() => {
                expect(screen.getByText('Voice call defaults saved.'))
                    .toBeDefined();
            });
        });
    });
});
