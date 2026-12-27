import { useEffect, useState } from 'react';
import type { ReactElement, SubmitEvent } from 'react';

import {
    VOICE_CALL_LANGUAGES,
    VOICE_CALL_SPEEDS,
    VOICE_CALL_VOICES,
    isVoiceCallLanguageCode,
    isVoiceCallSpeed,
    isVoiceCallVoiceId,
} from '../../shared/voiceCallTypes.ts';
import type { VoiceCallConfigResponse } from '../../shared/voiceCallTypes.ts';
import {
    RequestFailedError,
    deleteVoiceCallKey,
    getVoiceCallConfig,
    saveVoiceCallKey,
    updateVoiceCallSettings,
} from '../apiClient.ts';
import { Button } from './Button.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { Field } from './Field.tsx';
import { ListGroup } from './ListGroup.tsx';
import { ListRow } from './ListRow.tsx';
import { PanelHeader } from './PanelHeader.tsx';
import { Select } from './Select.tsx';

interface VoiceSettingsPanelProps {
    onClose: () => void;
}

function readErrorMessage(error: unknown, fallback: string): string {
    if (error instanceof RequestFailedError && error.serverMessage !== undefined) {
        return error.serverMessage;
    }

    return fallback;
}

function describeKeyStatus(config: VoiceCallConfigResponse): { title: string; description: string } {
    if (config.keySource === 'voice') {
        return {
            title: 'Dedicated voice key saved',
            description: 'Stored encrypted in the server vault (GEMINI_VOICE_API_KEY). Never sent to the browser or chat.',
        };
    }

    if (config.keySource === 'gemini') {
        return {
            title: 'Using Gemini provider key',
            description: 'Reusing GEMINI_API_KEY from the server vault. You can save a separate key for voice calls below.',
        };
    }

    return {
        title: 'Not configured',
        description: 'Add a free Google AI Studio API key to enable live voice calls.',
    };
}

function VoiceSettingsPanel({ onClose }: VoiceSettingsPanelProps): ReactElement {
    const [config, setConfig] = useState<VoiceCallConfigResponse | undefined>(undefined);
    const [keyDraft, setKeyDraft] = useState('');
    const [isSavingKey, setIsSavingKey] = useState(false);
    const [isSavingSettings, setIsSavingSettings] = useState(false);
    const [isRemovingKey, setIsRemovingKey] = useState(false);
    const [isConfirmRemoveOpen, setIsConfirmRemoveOpen] = useState(false);
    const [notice, setNotice] = useState<string | undefined>(undefined);
    const [problem, setProblem] = useState<string | undefined>(undefined);

    useEffect(() => {
        let isCurrent = true;

        getVoiceCallConfig()
            .then((loaded) => {
                if (isCurrent) {
                    setConfig(loaded);
                }
            })
            .catch((error: unknown) => {
                if (isCurrent) {
                    const message = readErrorMessage(error, 'Could not load voice call settings.');

                    setProblem(message);
                }
            });

        return () => {
            isCurrent = false;
        };
    }, []);

    function handleSaveKey(event: SubmitEvent<HTMLFormElement>): void {
        event.preventDefault();
        const trimmed = keyDraft.trim();

        if (trimmed === '' || isSavingKey) {
            return;
        }

        setIsSavingKey(true);
        setNotice(undefined);
        setProblem(undefined);
        saveVoiceCallKey(trimmed)
            .then((updated) => {
                setConfig(updated);
                setKeyDraft('');
                setNotice('Google AI Studio API key verified and saved to the server vault.');
            })
            .catch((error: unknown) => {
                const message = readErrorMessage(error, 'Could not save the API key.');

                setProblem(message);
            })
            .finally(() => {
                setIsSavingKey(false);
            });
    }

    function confirmRemoveKey(): void {
        setIsRemovingKey(true);
        setNotice(undefined);
        setProblem(undefined);
        deleteVoiceCallKey()
            .then((updated) => {
                setConfig(updated);
                setIsConfirmRemoveOpen(false);
                setNotice('Dedicated voice API key removed from the vault.');
            })
            .catch((error: unknown) => {
                const message = readErrorMessage(error, 'Could not remove the API key.');

                setProblem(message);
            })
            .finally(() => {
                setIsRemovingKey(false);
            });
    }

    function handleSettingChange(patch: Record<string, unknown>): void {
        setIsSavingSettings(true);
        setNotice(undefined);
        setProblem(undefined);
        updateVoiceCallSettings(patch)
            .then((savedSettings) => {
                setConfig(previous => (previous === undefined ? undefined : { ...previous, settings: savedSettings }));
                setNotice('Voice call defaults saved.');
            })
            .catch((error: unknown) => {
                const message = readErrorMessage(error, 'Could not save voice call defaults.');

                setProblem(message);
            })
            .finally(() => {
                setIsSavingSettings(false);
            });
    }

    const keyStatus = config === undefined ? undefined : describeKeyStatus(config);

    return (
        <section className="people-panel" aria-labelledby="voice-settings-title">
            <PanelHeader
                className="people-panel-header settings-page-header"
                closeLabel="Close voice call settings"
                onClose={onClose}
                title="Voice call"
                titleId="voice-settings-title"
                description="Live voice calls with Gemini Live (gemini-live-1) and your bot."
            />

            <div className="account-panel-content">
                {config === undefined && problem === undefined
                    ? <p className="settings-help-text" role="status">Loading...</p>
                    : null}
                {notice === undefined ? null : <p className="settings-help-text" role="status">{notice}</p>}
                {problem === undefined ? null : <p className="settings-error" role="alert">{problem}</p>}

                {config === undefined || keyStatus === undefined
                    ? null
                    : (
                            <>
                                <div className="settings-section">
                                    <ListGroup label="Google AI Studio API key" ariaLabel="Voice call API key status">
                                        <ListRow
                                            title={keyStatus.title}
                                            description={keyStatus.description}
                                            value={config.model}
                                        />
                                    </ListGroup>

                                    {config.canManageKey
                                        ? (
                                                <form className="voice-settings-key-form" onSubmit={handleSaveKey}>
                                                    <Field label={config.keySource === 'voice' ? 'Replace API key' : 'API key'}>
                                                        <input
                                                            type="password"
                                                            autoComplete="off"
                                                            spellCheck={false}
                                                            placeholder="AIza..."
                                                            value={keyDraft}
                                                            disabled={isSavingKey}
                                                            onChange={(event) => {
                                                                setKeyDraft(event.target.value);
                                                            }}
                                                        />
                                                    </Field>
                                                    <div className="bot-edit-actions">
                                                        <Button type="submit" disabled={isSavingKey || keyDraft.trim() === ''}>
                                                            {isSavingKey ? 'Verifying...' : 'Save key'}
                                                        </Button>
                                                        {config.keySource === 'voice'
                                                            ? (
                                                                    <Button
                                                                        tone="danger"
                                                                        disabled={isSavingKey || isRemovingKey}
                                                                        onClick={() => {
                                                                            setIsConfirmRemoveOpen(true);
                                                                        }}
                                                                    >
                                                                        Remove key
                                                                    </Button>
                                                                )
                                                            : null}
                                                    </div>
                                                </form>
                                            )
                                        : (
                                                <p className="settings-help-text">
                                                    Only the group owner can change the voice call API key.
                                                </p>
                                            )}

                                    <p className="settings-help-text">
                                        Create a free key in Google AI Studio. CloudBot keeps the key encrypted on the server and never sends your memory or chat history to Google automatically.
                                    </p>
                                </div>

                                <div className="settings-section">
                                    <ListGroup label="Defaults" ariaLabel="Voice call defaults">
                                        <ListRow
                                            title="Voice"
                                            trailingControl={(
                                                <Select
                                                    label="Default voice"
                                                    value={config.settings.voice}
                                                    disabled={isSavingSettings}
                                                    onChange={(event) => {
                                                        const value = event.target.value;

                                                        if (isVoiceCallVoiceId(value)) {
                                                            handleSettingChange({ voice: value });
                                                        }
                                                    }}
                                                >
                                                    {VOICE_CALL_VOICES.map(option => (
                                                        <option key={option.id} value={option.id}>
                                                            {`${option.label} (${option.tone})`}
                                                        </option>
                                                    ))}
                                                </Select>
                                            )}
                                        />
                                        <ListRow
                                            title="Speed"
                                            trailingControl={(
                                                <Select
                                                    label="Default speed"
                                                    value={String(config.settings.speed)}
                                                    disabled={isSavingSettings}
                                                    onChange={(event) => {
                                                        const value = Number(event.target.value);

                                                        if (isVoiceCallSpeed(value)) {
                                                            handleSettingChange({ speed: value });
                                                        }
                                                    }}
                                                >
                                                    {VOICE_CALL_SPEEDS.map(option => (
                                                        <option key={option} value={String(option)}>
                                                            {`${String(option)}x`}
                                                        </option>
                                                    ))}
                                                </Select>
                                            )}
                                        />
                                        <ListRow
                                            title="Language"
                                            trailingControl={(
                                                <Select
                                                    label="Default language"
                                                    value={config.settings.language}
                                                    disabled={isSavingSettings}
                                                    onChange={(event) => {
                                                        const value = event.target.value;

                                                        if (isVoiceCallLanguageCode(value)) {
                                                            handleSettingChange({ language: value });
                                                        }
                                                    }}
                                                >
                                                    {VOICE_CALL_LANGUAGES.map(option => (
                                                        <option key={option.code} value={option.code}>
                                                            {option.label}
                                                        </option>
                                                    ))}
                                                </Select>
                                            )}
                                        />
                                    </ListGroup>
                                    <p className="settings-help-text">
                                        On phones, CloudBot keeps the screen awake during a call when supported, but manually locking the screen may still pause or drop browser audio on iOS and some Android devices.
                                    </p>
                                </div>
                            </>
                        )}
            </div>

            {!isConfirmRemoveOpen
                ? null
                : (
                        <ConfirmDialog
                            title="Remove voice API key?"
                            message="CloudBot will delete GEMINI_VOICE_API_KEY from the server vault."
                            confirmLabel="Remove"
                            busyLabel="Removing..."
                            isBusy={isRemovingKey}
                            onConfirm={confirmRemoveKey}
                            onCancel={() => {
                                if (!isRemovingKey) {
                                    setIsConfirmRemoveOpen(false);
                                }
                            }}
                        />
                    )}
        </section>
    );
}

export { VoiceSettingsPanel };
export type { VoiceSettingsPanelProps };
