import { useState } from 'react';
import type { ReactElement, SubmitEvent } from 'react';

import type { BotSummary } from '../../shared/chatTypes.ts';
import {
    VOICE_CALL_LANGUAGES,
    VOICE_CALL_SPEEDS,
    VOICE_CALL_VOICES,
    isVoiceCallLanguageCode,
    isVoiceCallSpeed,
    isVoiceCallVoiceId,
} from '../../shared/voiceCallTypes.ts';
import { formatCallDuration } from '../useVoiceCall.ts';
import type { VoiceCallController } from '../useVoiceCall.ts';
import { useBackButton } from '../useBackButton.ts';
import { Button } from './Button.tsx';
import { CloudMascot } from './CloudMascot.tsx';
import { Field } from './Field.tsx';
import { Modal } from './Modal.tsx';
import { ChevronUpDownIcon, ChevronUpIcon, MicIcon, MicOffIcon, PhoneOffIcon, SettingsIcon } from './icons.tsx';

interface VoiceCallSheetProps {
    bot: BotSummary;
    call: VoiceCallController;
}

interface VoiceKeyModalProps {
    canManageKey: boolean;
    isSaving: boolean;
    errorText: string | undefined;
    onSubmit: (apiKey: string) => Promise<void>;
    onClose: () => void;
}

function describeExpandedStatus(call: VoiceCallController): string {
    if (call.botActivity === 'approvalRequired') {
        return 'Waiting for your approval in chat';
    }

    if (call.botActivity === 'working') {
        return 'Checking with your bot...';
    }

    if (call.status === 'connecting') {
        return 'Connecting...';
    }

    if (call.status === 'reconnecting') {
        if (call.reconnectReason === 'voiceChange') {
            return `Switching voice to ${call.settings.voice}...`;
        }

        if (call.reconnectReason === 'languageChange') {
            return 'Updating language...';
        }

        return 'Refreshing connection...';
    }

    if (call.isMuted) {
        return 'Muted';
    }

    return call.isSpeaking ? 'Speaking' : 'Listening';
}

function formatSpeedLabel(speed: number): string {
    return `${String(speed)}x`;
}

function VoiceCallSheet({ bot, call }: VoiceCallSheetProps): ReactElement {
    const [showSettingsCard, setShowSettingsCard] = useState(true);
    const collapseSheet = (): void => {
        call.setExpanded(false);
    };

    useBackButton(call.isExpanded, collapseSheet);

    const statusLine = describeExpandedStatus(call);
    const durationText = formatCallDuration(call.elapsedSeconds);
    const mascotMood = call.botActivity === 'approvalRequired'
        ? 'waiting'
        : call.botActivity === 'working'
            ? 'thinking'
            : call.isSpeaking
                ? 'done'
                : 'idle';
    const peakLevel = Math.max(0, ...call.waveformLevels);
    const haloScale = 1 + peakLevel * 0.28;

    return (
        <section className="voice-call-sheet" role="dialog" aria-modal="true" data-no-pull="true" aria-label={`Voice call with ${bot.name}`}>
            <header className="voice-call-sheet-header">
                <button
                    type="button"
                    className="voice-call-circle"
                    aria-label="Minimize voice call"
                    onClick={collapseSheet}
                >
                    <ChevronUpIcon />
                </button>
            </header>

            <div className="voice-call-sheet-body">
                <div className="voice-call-identity">
                    <div className="voice-call-hero-wrap">
                        <span
                            className={call.isSpeaking ? 'voice-call-hero-halo is-speaking' : 'voice-call-hero-halo'}
                            style={{ transform: `scale(${haloScale.toFixed(2)})` }}
                            aria-hidden="true"
                        />
                        <div className="voice-call-hero-avatar">
                            <CloudMascot
                                color={bot.mascotColor}
                                shape={bot.mascotShape}
                                eyes={bot.mascotEyes}
                                state={mascotMood}
                                size={54}
                            />
                        </div>
                    </div>
                    <h2 className="voice-call-bot-name">{bot.name}</h2>
                    <p className="voice-call-timer">{durationText}</p>
                    <p className="voice-call-status-text" role="status">{statusLine}</p>
                </div>

                {call.botActivity === 'approvalRequired'
                    ? (
                            <div className="voice-call-approval-banner" role="alert">
                                <p className="voice-call-approval-copy">
                                    {call.approvalSummary ?? 'An action needs your approval in the chat.'}
                                </p>
                                <button
                                    type="button"
                                    className="voice-call-approval-button"
                                    onClick={collapseSheet}
                                >
                                    Review in chat
                                </button>
                            </div>
                        )
                    : null}

                {showSettingsCard
                    ? (
                            <div className="voice-call-settings-card" role="group" aria-label="Voice call settings">
                                <label className="voice-call-setting-row">
                                    <span className="voice-call-setting-label">Voice</span>
                                    <span className="voice-call-select-wrap">
                                        <select
                                            className="voice-call-select"
                                            aria-label="Voice"
                                            value={call.settings.voice}
                                            onChange={(event) => {
                                                const chosen = event.target.value;

                                                if (isVoiceCallVoiceId(chosen)) {
                                                    call.setVoice(chosen);
                                                }
                                            }}
                                        >
                                            {VOICE_CALL_VOICES.map(option => (
                                                <option key={option.id} value={option.id}>
                                                    {`${option.label} (${option.tone})`}
                                                </option>
                                            ))}
                                        </select>
                                        <span className="voice-call-select-chevron" aria-hidden="true">
                                            <ChevronUpDownIcon />
                                        </span>
                                    </span>
                                </label>

                                <label className="voice-call-setting-row">
                                    <span className="voice-call-setting-label">Speed</span>
                                    <span className="voice-call-select-wrap">
                                        <select
                                            className="voice-call-select"
                                            aria-label="Speed"
                                            value={String(call.settings.speed)}
                                            onChange={(event) => {
                                                const parsed = Number(event.target.value);

                                                if (isVoiceCallSpeed(parsed)) {
                                                    call.setSpeed(parsed);
                                                }
                                            }}
                                        >
                                            {VOICE_CALL_SPEEDS.map(option => (
                                                <option key={option} value={String(option)}>
                                                    {formatSpeedLabel(option)}
                                                </option>
                                            ))}
                                        </select>
                                        <span className="voice-call-select-chevron" aria-hidden="true">
                                            <ChevronUpDownIcon />
                                        </span>
                                    </span>
                                </label>

                                <label className="voice-call-setting-row">
                                    <span className="voice-call-setting-label">Language</span>
                                    <span className="voice-call-select-wrap">
                                        <select
                                            className="voice-call-select"
                                            aria-label="Language"
                                            value={call.settings.language}
                                            onChange={(event) => {
                                                const chosen = event.target.value;

                                                if (isVoiceCallLanguageCode(chosen)) {
                                                    call.setLanguage(chosen);
                                                }
                                            }}
                                        >
                                            {VOICE_CALL_LANGUAGES.map(option => (
                                                <option key={option.code} value={option.code}>
                                                    {option.label}
                                                </option>
                                            ))}
                                        </select>
                                        <span className="voice-call-select-chevron" aria-hidden="true">
                                            <ChevronUpDownIcon />
                                        </span>
                                    </span>
                                </label>
                            </div>
                        )
                    : (
                            <div className="voice-call-captions-card" aria-label="Live call captions">
                                <div className="voice-call-waveform is-large" aria-hidden="true">
                                    {call.waveformLevels.map((level, index) => {
                                        const heightPercent = Math.round(14 + level * 86);

                                        return (
                                            <span
                                                key={index}
                                                className={call.isMuted && !call.isSpeaking ? 'voice-call-wave-bar is-muted' : 'voice-call-wave-bar'}
                                                style={{ height: `${String(heightPercent)}%` }}
                                            />
                                        );
                                    })}
                                </div>
                                {call.captions.length === 0
                                    ? (
                                            <p className="voice-call-captions-empty">
                                                {`Speak to start talking with ${bot.name}.`}
                                            </p>
                                        )
                                    : (
                                            <div className="voice-call-captions-list">
                                                {call.captions.slice(-4)
                                                    .map((entry) => {
                                                        const speakerLabel = entry.speaker === 'user' ? 'You' : bot.name;

                                                        return (
                                                            <p
                                                                key={entry.id}
                                                                className={entry.speaker === 'user' ? 'voice-call-caption is-user' : 'voice-call-caption'}
                                                            >
                                                                <strong>{`${speakerLabel}:`}</strong>
                                                                {` ${entry.text}`}
                                                            </p>
                                                        );
                                                    })}
                                            </div>
                                        )}
                            </div>
                        )}
            </div>

            <footer className="voice-call-sheet-footer">
                <div className="voice-call-footer-left">
                    <button
                        type="button"
                        className={call.isMuted ? 'voice-call-circle is-large is-muted-active' : 'voice-call-circle is-large'}
                        aria-label={call.isMuted ? 'Unmute microphone' : 'Mute microphone'}
                        aria-pressed={call.isMuted}
                        onClick={call.toggleMute}
                    >
                        {call.isMuted ? <MicOffIcon /> : <MicIcon />}
                    </button>
                    <button
                        type="button"
                        className={showSettingsCard ? 'voice-call-circle is-large is-toggled' : 'voice-call-circle is-large'}
                        aria-label="Toggle voice settings"
                        aria-pressed={showSettingsCard}
                        onClick={() => {
                            setShowSettingsCard(current => !current);
                        }}
                    >
                        <SettingsIcon />
                    </button>
                </div>

                <button
                    type="button"
                    className="voice-call-circle is-large is-hangup"
                    aria-label="End voice call"
                    onClick={call.endCall}
                >
                    <PhoneOffIcon />
                </button>
            </footer>
        </section>
    );
}

function VoiceKeyModal({ canManageKey, isSaving, errorText, onSubmit, onClose }: VoiceKeyModalProps): ReactElement {
    const [draftKey, setDraftKey] = useState('');

    function handleSubmit(event: SubmitEvent<HTMLFormElement>): void {
        event.preventDefault();
        const trimmed = draftKey.trim();

        if (trimmed === '' || isSaving) {
            return;
        }

        void onSubmit(trimmed);
    }

    return (
        <Modal labelledBy="voice-key-modal-title" onClose={onClose}>
            <div className="voice-key-modal">
                <h2 id="voice-key-modal-title" className="confirm-title">Set up voice call</h2>
                {canManageKey
                    ? (
                            <form className="voice-key-form" onSubmit={handleSubmit}>
                                <p className="settings-help-text">
                                    Voice calls use Gemini Live (gemini-live-1) on Google AI Studio&apos;s free tier. Your key is stored encrypted in CloudBot&apos;s server vault and never sent to the browser or chat.
                                </p>
                                <Field label="Google AI Studio API key">
                                    <input
                                        type="password"
                                        autoComplete="off"
                                        spellCheck={false}
                                        placeholder="AIza..."
                                        value={draftKey}
                                        disabled={isSaving}
                                        onChange={(event) => {
                                            setDraftKey(event.target.value);
                                        }}
                                    />
                                </Field>
                                <p className="settings-help-text">
                                    On the free tier, Google may use spoken call audio to improve models. CloudBot never sends your memory or chat history to Google automatically.
                                </p>
                                {errorText === undefined ? null : <p className="settings-error" role="alert">{errorText}</p>}
                                <div className="dialog-actions">
                                    <Button onClick={onClose} disabled={isSaving}>Cancel</Button>
                                    <Button type="submit" tone="selected" disabled={isSaving || draftKey.trim() === ''}>
                                        {isSaving ? 'Verifying...' : 'Save and call'}
                                    </Button>
                                </div>
                            </form>
                        )
                    : (
                            <div className="voice-key-form">
                                <p className="settings-help-text">
                                    No Gemini API key is configured for voice calls yet. Ask the group owner to add one in Account, Voice call.
                                </p>
                                <div className="dialog-actions">
                                    <Button onClick={onClose}>Close</Button>
                                </div>
                            </div>
                        )}
            </div>
        </Modal>
    );
}

export { VoiceCallSheet, VoiceKeyModal };
export type { VoiceCallSheetProps, VoiceKeyModalProps };
