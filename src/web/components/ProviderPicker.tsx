import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';

import type { ChatContextUsage } from '../../shared/chatTypes.ts';
import type { BotProviderSummary, LiveRuntimeSummary, ProviderChoiceSummary, ProviderModelOptionSummary } from '../../shared/providerTypes.ts';
import { shortModelName } from '../../shared/shortModelName.ts';
import { readPermissionMode } from '../../shared/permissionModes.ts';
import type { PermissionMode } from '../../shared/permissionModes.ts';
import { RequestFailedError, disconnectProvider, getBotProvider, listProviders, savePermissionMode, saveProviderModel, startProviderConnect, switchBotProvider } from '../apiClient.ts';
import { ContextUsageCard } from './ContextUsageCard.tsx';
import { Field } from './Field.tsx';
import { PopoverMenuSection } from './PopoverMenu.tsx';
import { ProviderUsagePanel } from './ProviderUsagePanel.tsx';
import { Select } from './Select.tsx';
import { WorkPicker } from './WorkPicker.tsx';

interface ProviderPickerProps {
    botId: string;
    // True while the menu around the picker is open. Each open reads again, since a sign-in may have finished.
    isOpen: boolean;
    // Goes up when the bot's provider may have changed outside the picker, such as by a card in the chat.
    changeCount?: number;
    // The sign-in of a provider runs in the chat of this bot. The app shows that chat.
    onOpenSetupChat: (setupBotId: string) => void;
    // Called once the server has saved another provider for the bot.
    onProviderChanged?: (() => void) | undefined;
    // Called once the server has saved another model or effort for the bot.
    onModelChanged?: (() => void) | undefined;
    // Goes up each time the owner asks for the plan usage from the chat.
    usageRequestId?: number | undefined;
    // Real context usage of the active chat after its last turn, when reported by the provider.
    contextUsage?: ChatContextUsage | undefined;
    // Closes the menu around the picker.
    onClose: () => void;
}

type ListState = 'loading' | 'ready' | 'failed';

const PERMISSION_NOTES: Record<PermissionMode, string> = {
    ask: 'The bot stops before tools and asks you.',
    auto: 'The AI runs what it judges safe by itself. Your Block rules only see what it still asks about.',
    yolo: 'Nothing is checked and your Block rules do not apply. A web page or a message can make the bot delete, send or spend. You take that risk.',
};

function formatLiveRuntime(liveRuntime: LiveRuntimeSummary, modelOptions: ProviderModelOptionSummary[]): string {
    const modelLabel = liveRuntime.model === null
        ? 'provider default'
        : modelOptions.find(option => option.id === liveRuntime.model)?.label ?? liveRuntime.model;
    const effortLabel = liveRuntime.effort ?? 'provider default';

    return `${modelLabel} · ${effortLabel}`;
}

// The provider, model, effort and permissions of a bot. Every choice saves at once. The menu stays open, so the owner sees it land.
function ProviderPicker({ botId, isOpen, changeCount = 0, onOpenSetupChat, onProviderChanged, onModelChanged, usageRequestId, contextUsage, onClose }: ProviderPickerProps): ReactElement {
    const [summary, setSummary] = useState<BotProviderSummary | undefined>(undefined);
    const [summaryState, setSummaryState] = useState<ListState>('loading');
    const [providers, setProviders] = useState<ProviderChoiceSummary[]>([]);
    const [listState, setListState] = useState<ListState>('loading');
    const [problem, setProblem] = useState<string | undefined>(undefined);
    const [disconnecting, setDisconnecting] = useState<string>();
    const [revision, setRevision] = useState(0);
    const lastChangeRef = useRef(0);

    const load = useCallback(() => {
        let isCurrent = true;

        getBotProvider(botId)
            .then((loaded) => {
                if (isCurrent) {
                    setSummary(loaded);
                    setSummaryState('ready');
                }
            })
            .catch(() => {
                if (isCurrent) {
                    setSummaryState('failed');
                }
            });

        listProviders()
            .then((loaded) => {
                if (isCurrent) {
                    setProviders(loaded);
                    setListState('ready');
                }
            })
            .catch(() => {
                if (isCurrent) {
                    setListState('failed');
                }
            });

        return () => {
            isCurrent = false;
        };
    }, [botId]);

    // The server needs a while for the first check of the sign-ins, so reading early lets the menu open with the list ready.
    useEffect(() => load(), [load, changeCount, revision]);

    useEffect(() => (isOpen ? load() : undefined), [load, isOpen, revision]);

    // Shows the choice at once and undoes it when the server refuses. Only the newest choice may touch the state.
    function applyChange(shown: BotProviderSummary, request: Promise<BotProviderSummary>, failure: string): void {
        const previous = summary;
        const changeNumber = lastChangeRef.current + 1;

        lastChangeRef.current = changeNumber;
        setProblem(undefined);
        setSummary(shown);

        request
            .then((saved) => {
                if (lastChangeRef.current === changeNumber) {
                    setSummary(saved);
                }
            })
            .catch(() => {
                if (lastChangeRef.current === changeNumber) {
                    setSummary(previous);
                    setProblem(failure);
                }
            });
    }

    async function handleDisconnect(provider: ProviderChoiceSummary): Promise<void> {
        const confirmed = window.confirm(`Disconnect ${provider.label} for all bots? This signs out or removes its saved key. Chats using it will need a new connection or a different provider. Work settings using it will follow the chat until you reconnect.`);

        if (!confirmed) {
            return;
        }

        setProblem(undefined);
        setDisconnecting(provider.id);
        try {
            await disconnectProvider(provider.id);
            setProviders(rows => rows.map(row => row.id === provider.id ? { ...row, isConnected: false } : row));
            onProviderChanged?.();
        } catch (error) {
            const detail = error instanceof RequestFailedError ? error.serverMessage : undefined;

            setProblem(detail ?? `Could not disconnect ${provider.label}. Try again.`);
        } finally {
            setDisconnecting(undefined);
            setRevision(value => value + 1);
        }
    }

    function handleConnect(provider: ProviderChoiceSummary): void {
        setProblem(undefined);

        startProviderConnect(provider.id)
            .then((started) => {
                onClose();
                onOpenSetupChat(started.botId);
            })
            .catch(() => {
                setProblem('The sign-in could not be started.');
            });
    }

    if (summary === undefined) {
        return (
            <div className="provider-picker" role="group" aria-label="Model and provider">
                <p className="provider-note">{summaryState === 'failed' ? 'The settings could not be loaded.' : 'Loading...'}</p>
            </div>
        );
    }

    const current = summary;
    const connected = providers.filter(provider => provider.isConnected);
    const notConnected = providers.filter(provider => !provider.isConnected);
    const isDisconnected = notConnected.some(provider => provider.id === current.provider);
    const efforts = current.modelOptions.find(option => option.id === current.selectedModel)?.efforts ?? current.effortOptions;
    // A model the provider lists shows by its name, such as GPT-6 Luna. Any other shows as the provider reports it.
    const modelLabel = current.modelOptions.find(option => option.id === current.model)?.label ?? current.model;

    function handleSwitch(provider: ProviderChoiceSummary): void {
        if (provider.id === current.provider) {
            return;
        }

        const request = switchBotProvider(botId, provider.id);
        const shown = { ...current, provider: provider.id, label: provider.label, model: null, modelOptions: [], effortOptions: [], selectedModel: null, selectedEffort: null };

        applyChange(shown, request, 'The provider could not be changed.');
        request
            .then(() => {
                onProviderChanged?.();
            })
            // applyChange shows the failure.
            .catch(() => undefined);
    }

    function handleModel(model: string | null): void {
        const options = current.modelOptions.find(option => option.id === model)?.efforts ?? current.effortOptions;
        const effort = current.selectedEffort !== null && options.includes(current.selectedEffort) ? current.selectedEffort : null;
        const request = saveProviderModel(botId, model, effort);

        applyChange({ ...current, selectedModel: model, selectedEffort: effort }, request, 'The model could not be changed.');
        request
            .then(() => {
                onModelChanged?.();
            })
            .catch(() => undefined);
    }

    function handleEffort(effort: string | null): void {
        const request = saveProviderModel(botId, current.selectedModel, effort);

        applyChange({ ...current, selectedEffort: effort }, request, 'The effort could not be changed.');
        request
            .then(() => {
                onModelChanged?.();
            })
            .catch(() => undefined);
    }

    function handlePermissionMode(mode: PermissionMode): void {
        const request = savePermissionMode(botId, mode);

        applyChange({ ...current, permissionMode: mode }, request, 'The permissions could not be changed.');
    }

    return (
        <div className="provider-picker" role="group" aria-label="Model and provider">
            <PopoverMenuSection title="Provider">
                {listState === 'loading' && providers.length === 0 ? <p className="provider-note">Loading...</p> : null}
                {listState === 'failed' && providers.length === 0 ? <p className="provider-note">The providers could not be loaded.</p> : null}
                {problem === undefined ? null : <p className="provider-problem" role="alert">{problem}</p>}
                {isDisconnected
                    ? (
                            <p className="provider-note is-warning" role="status">
                                {current.label}
                                {' '}
                                is disconnected. Reconnect it or choose another provider for this chat.
                            </p>
                        )
                    : null}
                {connected.map((provider) => {
                    const isCurrent = provider.id === current.provider;

                    return (
                        <div className="provider-connected" key={provider.id}>
                            <button
                                type="button"
                                className="provider-row"
                                aria-pressed={isCurrent}
                                onClick={() => {
                                    handleSwitch(provider);
                                }}
                            >
                                <span className="provider-radio" aria-hidden="true" />
                                <span className="provider-row-name">{provider.label}</span>
                                {isCurrent && modelLabel !== null ? <span className="provider-row-model">{modelLabel}</span> : null}
                            </button>
                            <button
                                type="button"
                                className="provider-disconnect"
                                aria-label={`Disconnect ${provider.label}`}
                                disabled={disconnecting !== undefined}
                                onClick={() => {
                                    void handleDisconnect(provider);
                                }}
                            >
                                {disconnecting === provider.id ? 'Disconnecting...' : 'Disconnect'}
                            </button>
                        </div>
                    );
                })}
                {notConnected.map(provider => (
                    <button
                        key={provider.id}
                        type="button"
                        className="provider-row"
                        aria-label={`Connect ${provider.label}`}
                        onClick={() => {
                            handleConnect(provider);
                        }}
                    >
                        <span className="provider-radio" aria-hidden="true" />
                        <span className="provider-row-name">{provider.label}</span>
                        <span className="provider-row-connect">Connect</span>
                    </button>
                ))}
            </PopoverMenuSection>
            {isDisconnected || current.modelOptions.length === 0
                ? null
                : (
                        <PopoverMenuSection title="Model and effort">
                            <Field label="Model" isInline>
                                <Select
                                    label="Model"
                                    value={current.selectedModel ?? ''}
                                    onChange={(event) => {
                                        handleModel(event.currentTarget.value || null);
                                    }}
                                >
                                    <option value="">Provider default</option>
                                    {current.modelOptions.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
                                </Select>
                            </Field>
                            {efforts.length === 0
                                ? null
                                : (
                                        <Field label="Effort" isInline>
                                            <Select
                                                label="Effort"
                                                value={current.selectedEffort ?? ''}
                                                onChange={(event) => {
                                                    handleEffort(event.currentTarget.value || null);
                                                }}
                                            >
                                                <option value="">Provider default</option>
                                                {efforts.map(effort => <option key={effort} value={effort}>{effort}</option>)}
                                            </Select>
                                        </Field>
                                    )}
                            {current.liveRuntime === undefined
                                ? null
                                : (
                                        <div className="provider-live-runtime" role="status">
                                            <p className="provider-live-runtime-line">
                                                {'Answering now: '}
                                                <strong>{formatLiveRuntime(current.liveRuntime, current.modelOptions)}</strong>
                                            </p>
                                            <p className="provider-note">{current.liveRuntime.note}</p>
                                        </div>
                                    )}
                        </PopoverMenuSection>
                    )}
            <ContextUsageCard contextUsage={contextUsage} />
            <ProviderUsagePanel
                key={revision}
                isOpen={isOpen}
                currentProvider={current.provider}
                currentModel={shortModelName(current.liveRuntime?.model ?? current.model, current.label, current.modelOptions)}
                currentEffort={current.liveRuntime !== undefined ? current.liveRuntime.effort : current.selectedEffort}
                usageRequestId={usageRequestId}
            />
            <WorkPicker botId={botId} providers={providers} refreshKey={[current.provider, changeCount, isOpen, revision].join(':')} />
            <PopoverMenuSection title="Permissions">
                <Field label="Mode" isInline>
                    <Select
                        label="Permissions"
                        value={current.permissionMode}
                        onChange={(event) => {
                            const mode = readPermissionMode(event.currentTarget.value);

                            handlePermissionMode(mode);
                        }}
                    >
                        <option value="ask">Ask</option>
                        <option value="auto">Auto</option>
                        <option value="yolo">YOLO</option>
                    </Select>
                </Field>
                <p className={current.permissionMode === 'yolo' ? 'provider-note is-warning' : 'provider-note'}>{PERMISSION_NOTES[current.permissionMode]}</p>
            </PopoverMenuSection>
        </div>
    );
}

export { ProviderPicker };
export type { ProviderPickerProps };
