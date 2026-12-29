import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ReactElement, SyntheticEvent } from 'react';

import type { ChatContextUsage } from '../../shared/chatTypes.ts';
import type { BotProviderSummary, LiveRuntimeSummary, ProviderChoiceSummary, ProviderModelOptionSummary } from '../../shared/providerTypes.ts';
import { shortModelName } from '../../shared/shortModelName.ts';
import { readPermissionMode } from '../../shared/permissionModes.ts';
import type { PermissionMode } from '../../shared/permissionModes.ts';
import {
    RequestFailedError,
    disconnectProvider,
    getBotProvider,
    listProviders,
    renameProviderAccount,
    savePermissionMode,
    saveProviderModel,
    startProviderConnect,
    streamProviders,
    switchBotProvider,
} from '../apiClient.ts';
import { ContextUsageCard } from './ContextUsageCard.tsx';
import { Field } from './Field.tsx';
import { ChevronIcon, DisconnectIcon, EditIcon, PlusIcon } from './icons.tsx';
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

interface ProviderGroup {
    baseProvider: string;
    brandLabel: string;
    accounts: ProviderChoiceSummary[];
}

type ListState = 'loading' | 'ready' | 'failed';

const MAX_ACCOUNT_LABEL_LENGTH = 40;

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

function baseProviderOf(provider: ProviderChoiceSummary): string {
    if (provider.baseProvider !== undefined && provider.baseProvider.length > 0) {
        return provider.baseProvider;
    }

    const separator = provider.id.indexOf('--');

    return separator === -1 ? provider.id : provider.id.slice(0, separator);
}

// Strips the trailing "(Account)" suffix so a group heading shows just the provider brand name.
function brandLabelOf(provider: ProviderChoiceSummary): string {
    if (provider.accountLabel !== undefined && provider.accountLabel.length > 0) {
        const suffix = ` (${provider.accountLabel})`;

        if (provider.label.endsWith(suffix)) {
            return provider.label.slice(0, -suffix.length);
        }
    }

    return provider.label;
}

function groupConnectedProviders(connected: ProviderChoiceSummary[]): ProviderGroup[] {
    const groups: ProviderGroup[] = [];
    const byBase = new Map<string, ProviderGroup>();

    connected.forEach((account) => {
        const baseProvider = baseProviderOf(account);
        const existing = byBase.get(baseProvider);

        if (existing === undefined) {
            const created: ProviderGroup = {
                baseProvider,
                brandLabel: brandLabelOf(account),
                accounts: [account],
            };

            byBase.set(baseProvider, created);
            groups.push(created);
        } else {
            existing.accounts.push(account);
        }
    });

    return groups;
}

function singleAccountSubtitle(provider: ProviderChoiceSummary, isCurrent: boolean, modelLabel: string | null): string | undefined {
    const accountLabel = provider.accountLabel !== undefined && provider.accountLabel.length > 0 ? provider.accountLabel : undefined;

    if (isCurrent && modelLabel !== null) {
        return accountLabel === undefined ? modelLabel : `${accountLabel} · ${modelLabel}`;
    }

    return accountLabel;
}

// The provider, model, effort and permissions of a bot. Every choice saves at once. The menu stays open, so the owner sees it land.
function ProviderPicker({ botId, isOpen, changeCount = 0, onOpenSetupChat, onProviderChanged, onModelChanged, usageRequestId, contextUsage, onClose }: ProviderPickerProps): ReactElement {
    const [summary, setSummary] = useState<BotProviderSummary | undefined>(undefined);
    const [summaryState, setSummaryState] = useState<ListState>('loading');
    const [providers, setProviders] = useState<ProviderChoiceSummary[]>([]);
    const [pendingProviderIds, setPendingProviderIds] = useState<string[]>([]);
    const [listState, setListState] = useState<ListState>('loading');
    const [problem, setProblem] = useState<string | undefined>(undefined);
    const [disconnecting, setDisconnecting] = useState<string>();
    const [renamingId, setRenamingId] = useState<string | undefined>(undefined);
    const [renameDraft, setRenameDraft] = useState('');
    const [isSavingRename, setIsSavingRename] = useState(false);
    const [addingProvider, setAddingProvider] = useState<string | undefined>(undefined);
    const [addAccountDraft, setAddAccountDraft] = useState('');
    const [isProviderSectionOpen, setIsProviderSectionOpen] = useState(false);
    const [availableOpenOverride, setAvailableOpenOverride] = useState<boolean | undefined>(undefined);
    const [expandedProviders, setExpandedProviders] = useState<string[]>([]);
    const [revision, setRevision] = useState(0);
    const idPrefix = useId();
    const lastChangeRef = useRef(0);
    const wasOpenRef = useRef(isOpen);
    const loadIdRef = useRef(0);
    const cancelLoadRef = useRef<(() => void) | undefined>(undefined);

    const load = useCallback(() => {
        cancelLoadRef.current?.();
        loadIdRef.current += 1;
        const loadId = loadIdRef.current;
        const isCurrent = (): boolean => loadIdRef.current === loadId;

        getBotProvider(botId)
            .then((loaded) => {
                if (isCurrent()) {
                    setSummary(loaded);
                    setSummaryState('ready');
                }
            })
            .catch(() => {
                if (isCurrent()) {
                    setSummaryState('failed');
                }
            });

        let cancelStream: (() => void) | undefined;

        if (typeof streamProviders === 'function') {
            let receivedSnapshot = false;

            cancelStream = streamProviders({
                onSnapshot: (snapshot) => {
                    if (!isCurrent()) {
                        return;
                    }

                    receivedSnapshot = true;
                    setProviders(snapshot.providers);
                    setPendingProviderIds(snapshot.pendingIds);
                    setListState(snapshot.pendingIds.length === 0 ? 'ready' : 'loading');
                },
                onUpdate: (update) => {
                    if (!isCurrent()) {
                        return;
                    }

                    setProviders(current => current.map(row => (row.id === update.id ? { ...row, isConnected: update.isConnected } : row)));
                    setPendingProviderIds(current => current.filter(id => id !== update.id));
                },
                onDone: () => {
                    if (!isCurrent()) {
                        return;
                    }

                    setPendingProviderIds([]);
                    setListState('ready');
                },
                onError: () => {
                    if (!isCurrent()) {
                        return;
                    }

                    setPendingProviderIds([]);
                    if (!receivedSnapshot) {
                        setListState('failed');
                    } else {
                        setListState('ready');
                    }
                },
            });
        } else {
            listProviders()
                .then((loaded) => {
                    if (isCurrent()) {
                        setProviders(loaded);
                        setPendingProviderIds([]);
                        setListState('ready');
                    }
                })
                .catch(() => {
                    if (isCurrent()) {
                        setPendingProviderIds([]);
                        setListState('failed');
                    }
                });
        }

        const cancel = (): void => {
            if (loadIdRef.current === loadId) {
                loadIdRef.current += 1;
            }

            cancelStream?.();
        };

        cancelLoadRef.current = cancel;

        return cancel;
    }, [botId]);

    // The server keeps a warm provider check cache, and reading once on mount lets the menu open with data ready.
    useEffect(() => load(), [load, changeCount, revision]);

    // Re-reads only when the menu transitions from closed to open, avoiding duplicate fetches on mount or close.
    useEffect(() => {
        const didOpen = isOpen && !wasOpenRef.current;

        wasOpenRef.current = isOpen;

        return didOpen ? load() : undefined;
    }, [load, isOpen]);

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
            setProviders((rows) => {
                if (provider.isAdditionalAccount === true) {
                    return rows.filter(row => row.id !== provider.id);
                }

                return rows.map(row => row.id === provider.id ? { ...row, isConnected: false } : row);
            });
            const disconnectedBase = baseProviderOf(provider);

            setRenamingId(currentId => (currentId === provider.id ? undefined : currentId));
            setAddingProvider(currentBase => (currentBase === disconnectedBase ? undefined : currentBase));
            if (addingProvider === disconnectedBase) {
                setAddAccountDraft('');
            }

            onProviderChanged?.();
        } catch (error) {
            const detail = error instanceof RequestFailedError ? error.serverMessage : undefined;

            setProblem(detail ?? `Could not disconnect ${provider.label}. Try again.`);
        } finally {
            setDisconnecting(undefined);
            setRevision(value => value + 1);
        }
    }

    function handleConnect(providerId: string, options?: { accountLabel?: string; addAccount?: boolean }): void {
        setProblem(undefined);

        const request = options === undefined ? startProviderConnect(providerId) : startProviderConnect(providerId, options);

        request
            .then((started) => {
                setAddingProvider(undefined);
                setAddAccountDraft('');
                onClose();
                onOpenSetupChat(started.botId);
            })
            .catch(() => {
                setProblem('The sign-in could not be started.');
            });
    }

    function handleAddAccountSubmit(event: SyntheticEvent<HTMLFormElement>, baseProvider: string): void {
        event.preventDefault();

        const trimmed = addAccountDraft.trim();

        handleConnect(baseProvider, {
            addAccount: true,
            ...(trimmed.length === 0 ? {} : { accountLabel: trimmed }),
        });
    }

    async function handleRenameSubmit(event: SyntheticEvent<HTMLFormElement>, provider: ProviderChoiceSummary): Promise<void> {
        event.preventDefault();

        if (isSavingRename) {
            return;
        }

        const trimmed = renameDraft.trim();

        if (provider.isAdditionalAccount === true && trimmed.length === 0) {
            setProblem('Enter a name for this account.');

            return;
        }

        setProblem(undefined);
        setIsSavingRename(true);
        try {
            const updated = await renameProviderAccount(provider.id, trimmed);

            setProviders(rows => rows.map(row => row.id === provider.id ? updated : row));
            setSummary(currentSummary => (
                currentSummary !== undefined && currentSummary.provider === provider.id
                    ? { ...currentSummary, label: updated.label, accountLabel: updated.accountLabel }
                    : currentSummary
            ));

            setRenamingId(undefined);
            setRenameDraft('');
            onProviderChanged?.();
        } catch (error) {
            const detail = error instanceof RequestFailedError ? error.serverMessage : undefined;

            setProblem(detail ?? `Could not rename ${provider.label}.`);
        } finally {
            setIsSavingRename(false);
        }
    }

    if (summary === undefined) {
        return (
            <div className="provider-picker" role="group" aria-label="Model and provider">
                <p className="provider-note">{summaryState === 'failed' ? 'The settings could not be loaded.' : 'Loading...'}</p>
            </div>
        );
    }

    const current = summary;
    const pendingSet = new Set(pendingProviderIds);
    const connected = providers.filter(provider => provider.isConnected);
    const connectedGroups = groupConnectedProviders(connected);
    const connectedBaseList = connectedGroups.map(group => group.baseProvider);
    const connectedBaseProviders = new Set(connectedBaseList);
    // Disconnected extra accounts are not shown in Available to connect. Primary providers with no active account appear there once checked.
    const notConnected = providers.filter((provider) => {
        const baseProvider = baseProviderOf(provider);

        return !provider.isConnected && !pendingSet.has(provider.id) && provider.isAdditionalAccount !== true && !connectedBaseProviders.has(baseProvider);
    });
    const isStillChecking = pendingProviderIds.length > 0;
    const isDisconnected = providers.length > 0 && !pendingSet.has(current.provider) && !connected.some(provider => provider.id === current.provider);
    const efforts = current.modelOptions.find(option => option.id === current.selectedModel)?.efforts ?? current.effortOptions;
    // A model the provider lists shows by its name, such as GPT-6 Luna. Any other shows as the provider reports it.
    const modelLabel = current.modelOptions.find(option => option.id === current.model)?.label ?? current.model;
    const currentBrandLabel = current.accountLabel !== undefined && current.label.endsWith(` (${current.accountLabel})`)
        ? current.label.slice(0, -(` (${current.accountLabel})`.length))
        : current.label;
    const showAvailableExpanded = availableOpenOverride ?? (connectedGroups.length === 0 && !isStillChecking);

    function handleSwitch(provider: ProviderChoiceSummary): void {
        if (provider.id === current.provider) {
            return;
        }

        const request = switchBotProvider(botId, provider.id);
        const shown = {
            ...current,
            provider: provider.id,
            ...(provider.baseProvider === undefined ? {} : { baseProvider: provider.baseProvider }),
            ...(provider.accountLabel === undefined ? {} : { accountLabel: provider.accountLabel }),
            label: provider.label,
            model: null,
            modelOptions: [],
            effortOptions: [],
            selectedModel: null,
            selectedEffort: null,
        };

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

    function toggleRename(provider: ProviderChoiceSummary): void {
        if (isSavingRename) {
            return;
        }

        setProblem(undefined);
        setAddingProvider(undefined);
        setAddAccountDraft('');

        if (renamingId === provider.id) {
            setRenamingId(undefined);
            setRenameDraft('');

            return;
        }

        setRenamingId(provider.id);
        setRenameDraft(provider.accountLabel ?? '');
    }

    function toggleAddAccount(baseProvider: string): void {
        if (isSavingRename) {
            return;
        }

        setProblem(undefined);
        setRenamingId(undefined);
        setRenameDraft('');
        setAddingProvider(currentBase => (currentBase === baseProvider ? undefined : baseProvider));
        setAddAccountDraft('');
    }

    function toggleProviderGroup(baseProvider: string): void {
        setExpandedProviders(currentExpanded => (
            currentExpanded.includes(baseProvider)
                ? currentExpanded.filter(item => item !== baseProvider)
                : [...currentExpanded, baseProvider]
        ));
    }

    function renderAddAccountForm(group: ProviderGroup): ReactElement {
        return (
            <form
                className="provider-inline-form"
                onSubmit={(event) => {
                    handleAddAccountSubmit(event, group.baseProvider);
                }}
            >
                <input
                    type="text"
                    className="provider-inline-input"
                    aria-label={`New ${group.brandLabel} account name`}
                    placeholder="Account name (e.g. Work)"
                    maxLength={MAX_ACCOUNT_LABEL_LENGTH}
                    value={addAccountDraft}
                    onChange={(event) => {
                        setAddAccountDraft(event.currentTarget.value);
                    }}
                />
                <div className="provider-inline-actions">
                    <button
                        type="button"
                        className="provider-quiet-btn"
                        onClick={() => {
                            setAddingProvider(undefined);
                            setAddAccountDraft('');
                        }}
                    >
                        Cancel
                    </button>
                    <button type="submit" className="provider-connect-btn">Connect</button>
                </div>
            </form>
        );
    }

    function renderRenameForm(provider: ProviderChoiceSummary): ReactElement {
        return (
            <form
                className="provider-inline-form"
                onSubmit={(event) => {
                    void handleRenameSubmit(event, provider);
                }}
            >
                <input
                    type="text"
                    className="provider-inline-input"
                    aria-label={`Account name for ${provider.label}`}
                    placeholder="Account name"
                    maxLength={MAX_ACCOUNT_LABEL_LENGTH}
                    value={renameDraft}
                    onChange={(event) => {
                        setRenameDraft(event.currentTarget.value);
                    }}
                />
                <div className="provider-inline-actions">
                    <button
                        type="button"
                        className="provider-quiet-btn"
                        onClick={() => {
                            setRenamingId(undefined);
                            setRenameDraft('');
                        }}
                    >
                        Cancel
                    </button>
                    <button type="submit" className="provider-connect-btn" disabled={isSavingRename}>
                        {isSavingRename ? 'Saving...' : 'Save'}
                    </button>
                </div>
            </form>
        );
    }

    const providerSectionPanelId = `${idPrefix}-provider-section`;
    const availablePanelId = `${idPrefix}-available-providers`;
    const sectionSummary = isDisconnected
        ? `${current.label} · Disconnected`
        : modelLabel === null
            ? current.label
            : `${current.label} · ${modelLabel}`;

    return (
        <div className="provider-picker" role="group" aria-label="Model and provider">
            <section className="popover-menu-section" aria-label="Provider">
                <h3 className="popover-menu-section-heading">
                    <button
                        type="button"
                        className="provider-section-toggle"
                        aria-expanded={isProviderSectionOpen}
                        aria-controls={providerSectionPanelId}
                        onClick={() => {
                            setIsProviderSectionOpen(isSectionOpen => !isSectionOpen);
                        }}
                    >
                        <span className="provider-section-toggle-top">
                            <span className="popover-menu-section-title">Provider</span>
                            <span className="provider-section-chevron" aria-hidden="true">
                                <ChevronIcon />
                            </span>
                        </span>
                        {isProviderSectionOpen
                            ? null
                            : (
                                    <span className={isDisconnected ? 'provider-section-summary is-warning' : 'provider-section-summary'}>
                                        <span className={isDisconnected ? 'provider-active-dot is-warning' : 'provider-active-dot'} aria-hidden="true" />
                                        <span className="provider-section-summary-text">{sectionSummary}</span>
                                    </span>
                                )}
                    </button>
                </h3>
                {isProviderSectionOpen
                    ? (
                            <div id={providerSectionPanelId} className="provider-section-body">
                                {listState === 'loading' && providers.length === 0 ? <p className="provider-note">Loading...</p> : null}
                                {listState === 'failed' && providers.length === 0
                                    ? (
                                            <div className="provider-retry-row">
                                                <p className="provider-note">The providers could not be loaded.</p>
                                                <button
                                                    type="button"
                                                    className="provider-quiet-btn"
                                                    onClick={() => {
                                                        setListState('loading');
                                                        setRevision(value => value + 1);
                                                    }}
                                                >
                                                    Retry
                                                </button>
                                            </div>
                                        )
                                    : null}
                                {isDisconnected
                                    ? (
                                            <p className="provider-note is-warning" role="status">
                                                {current.label}
                                                {' '}
                                                is disconnected. Reconnect it or choose another provider for this chat.
                                            </p>
                                        )
                                    : null}
                                {connectedGroups.length === 0
                                    ? null
                                    : (
                                            <div className="provider-subsection" role="group" aria-label="Connected providers">
                                                <span className="provider-subhead">Connected</span>
                                                <div className="provider-groups">
                                                    {connectedGroups.map((group) => {
                                                        const isAddingHere = addingProvider === group.baseProvider;
                                                        const singleAccount = group.accounts.length === 1 ? group.accounts[0] : undefined;

                                                        // A provider with a single connected account needs no accordion. Direct icon actions handle rename, add and disconnect.
                                                        if (singleAccount !== undefined) {
                                                            const isCurrent = singleAccount.id === current.provider;
                                                            const isRenaming = renamingId === singleAccount.id;
                                                            const subtitle = singleAccountSubtitle(singleAccount, isCurrent, modelLabel);
                                                            const rowAccessibleName = isCurrent && modelLabel !== null ? `${singleAccount.label} ${modelLabel}` : singleAccount.label;
                                                            const cardClassName = isCurrent ? 'provider-card is-active' : 'provider-card';

                                                            return (
                                                                <div className={cardClassName} key={group.baseProvider}>
                                                                    <div className="provider-single-row">
                                                                        <button
                                                                            type="button"
                                                                            className="provider-row provider-single-select"
                                                                            aria-label={rowAccessibleName}
                                                                            aria-pressed={isCurrent}
                                                                            onClick={() => {
                                                                                handleSwitch(singleAccount);
                                                                            }}
                                                                        >
                                                                            <span className="provider-radio" aria-hidden="true" />
                                                                            <span className="provider-single-copy">
                                                                                <span className="provider-row-name">{group.brandLabel}</span>
                                                                                {subtitle === undefined ? null : <span className="provider-single-meta">{subtitle}</span>}
                                                                            </span>
                                                                        </button>
                                                                        <div className="provider-action-group">
                                                                            <button
                                                                                type="button"
                                                                                className="provider-icon-btn"
                                                                                aria-label={`Rename ${singleAccount.label}`}
                                                                                aria-expanded={isRenaming}
                                                                                title={`Rename ${singleAccount.label}`}
                                                                                disabled={isSavingRename}
                                                                                onClick={() => {
                                                                                    toggleRename(singleAccount);
                                                                                }}
                                                                            >
                                                                                <EditIcon />
                                                                            </button>
                                                                            <button
                                                                                type="button"
                                                                                className="provider-icon-btn"
                                                                                aria-label={`Add account for ${group.brandLabel}`}
                                                                                aria-expanded={isAddingHere}
                                                                                title={`Add account for ${group.brandLabel}`}
                                                                                disabled={isSavingRename}
                                                                                onClick={() => {
                                                                                    toggleAddAccount(group.baseProvider);
                                                                                }}
                                                                            >
                                                                                <PlusIcon />
                                                                            </button>
                                                                            <button
                                                                                type="button"
                                                                                className="provider-icon-btn is-danger"
                                                                                aria-label={`Disconnect ${singleAccount.label}`}
                                                                                aria-busy={disconnecting === singleAccount.id}
                                                                                title={`Disconnect ${singleAccount.label}`}
                                                                                disabled={disconnecting !== undefined}
                                                                                onClick={() => {
                                                                                    void handleDisconnect(singleAccount);
                                                                                }}
                                                                            >
                                                                                <DisconnectIcon />
                                                                            </button>
                                                                        </div>
                                                                    </div>
                                                                    {isRenaming ? renderRenameForm(singleAccount) : null}
                                                                    {isAddingHere ? renderAddAccountForm(group) : null}
                                                                </div>
                                                            );
                                                        }

                                                        const isExpanded = expandedProviders.includes(group.baseProvider);
                                                        const accountCountLabel = `${String(group.accounts.length)} accounts`;
                                                        const activeAccount = group.accounts.find(account => account.id === current.provider);
                                                        const activeAccountName = activeAccount === undefined ? undefined : (activeAccount.accountLabel ?? 'Default');
                                                        const activeSummary = activeAccountName === undefined
                                                            ? undefined
                                                            : modelLabel === null
                                                                ? activeAccountName
                                                                : `${activeAccountName} · ${modelLabel}`;
                                                        const panelId = `${idPrefix}-provider-${group.baseProvider}`;
                                                        const groupClassName = activeAccount === undefined ? 'provider-group' : 'provider-group is-active';

                                                        return (
                                                            <div className={groupClassName} key={group.baseProvider}>
                                                                <div className="provider-group-header">
                                                                    <button
                                                                        type="button"
                                                                        className="provider-group-toggle"
                                                                        aria-expanded={isExpanded}
                                                                        aria-controls={panelId}
                                                                        onClick={() => {
                                                                            toggleProviderGroup(group.baseProvider);
                                                                        }}
                                                                    >
                                                                        <span className="provider-group-top-row">
                                                                            <span className="provider-group-chevron" aria-hidden="true">
                                                                                <ChevronIcon />
                                                                            </span>
                                                                            <span className="provider-group-title">{group.brandLabel}</span>
                                                                            <span className="provider-group-count">{accountCountLabel}</span>
                                                                        </span>
                                                                        {activeSummary === undefined || isExpanded
                                                                            ? null
                                                                            : (
                                                                                    <span className="provider-group-meta">
                                                                                        <span className="provider-group-active">
                                                                                            <span className="provider-active-dot" aria-hidden="true" />
                                                                                            <span className="sr-only">{'Active: '}</span>
                                                                                            <span className="provider-group-active-text">{activeSummary}</span>
                                                                                        </span>
                                                                                    </span>
                                                                                )}
                                                                    </button>
                                                                    <button
                                                                        type="button"
                                                                        className="provider-add-account-btn"
                                                                        aria-label={`Add account for ${group.brandLabel}`}
                                                                        aria-expanded={isAddingHere}
                                                                        disabled={isSavingRename}
                                                                        onClick={() => {
                                                                            toggleAddAccount(group.baseProvider);
                                                                        }}
                                                                    >
                                                                        <PlusIcon />
                                                                        <span>Account</span>
                                                                    </button>
                                                                </div>
                                                                {isAddingHere ? renderAddAccountForm(group) : null}
                                                                {isExpanded
                                                                    ? (
                                                                            <div id={panelId} className="provider-account-list">
                                                                                {group.accounts.map((provider) => {
                                                                                    const isCurrent = provider.id === current.provider;
                                                                                    const isRenaming = renamingId === provider.id;
                                                                                    const accountDisplayName = provider.accountLabel ?? 'Default';
                                                                                    const rowAccessibleName = isCurrent && modelLabel !== null ? `${provider.label} ${modelLabel}` : provider.label;
                                                                                    const rowClassName = isCurrent ? 'provider-connected is-active' : 'provider-connected';

                                                                                    return (
                                                                                        <div className="provider-account" key={provider.id}>
                                                                                            <div className={rowClassName}>
                                                                                                <button
                                                                                                    type="button"
                                                                                                    className="provider-row provider-account-select"
                                                                                                    aria-label={rowAccessibleName}
                                                                                                    aria-pressed={isCurrent}
                                                                                                    onClick={() => {
                                                                                                        handleSwitch(provider);
                                                                                                    }}
                                                                                                >
                                                                                                    <span className="provider-radio" aria-hidden="true" />
                                                                                                    <span className="provider-single-copy">
                                                                                                        <span className="provider-row-name">{accountDisplayName}</span>
                                                                                                        {isCurrent && modelLabel !== null ? <span className="provider-single-meta">{modelLabel}</span> : null}
                                                                                                    </span>
                                                                                                </button>
                                                                                                <div className="provider-action-group">
                                                                                                    <button
                                                                                                        type="button"
                                                                                                        className="provider-icon-btn"
                                                                                                        aria-label={`Rename ${provider.label}`}
                                                                                                        aria-expanded={isRenaming}
                                                                                                        title={`Rename ${provider.label}`}
                                                                                                        disabled={isSavingRename}
                                                                                                        onClick={() => {
                                                                                                            toggleRename(provider);
                                                                                                        }}
                                                                                                    >
                                                                                                        <EditIcon />
                                                                                                    </button>
                                                                                                    <button
                                                                                                        type="button"
                                                                                                        className="provider-icon-btn is-danger"
                                                                                                        aria-label={`Disconnect ${provider.label}`}
                                                                                                        aria-busy={disconnecting === provider.id}
                                                                                                        title={`Disconnect ${provider.label}`}
                                                                                                        disabled={disconnecting !== undefined}
                                                                                                        onClick={() => {
                                                                                                            void handleDisconnect(provider);
                                                                                                        }}
                                                                                                    >
                                                                                                        <DisconnectIcon />
                                                                                                    </button>
                                                                                                </div>
                                                                                            </div>
                                                                                            {isRenaming ? renderRenameForm(provider) : null}
                                                                                        </div>
                                                                                    );
                                                                                })}
                                                                            </div>
                                                                        )
                                                                    : null}
                                                            </div>
                                                        );
                                                    })}
                                                </div>
                                            </div>
                                        )}
                                {isStillChecking
                                    ? <p className="provider-note provider-checking-note" role="status">Checking other providers...</p>
                                    : null}
                                {notConnected.length === 0
                                    ? null
                                    : (
                                            <div className="provider-subsection" role="group" aria-label="Available to connect">
                                                <button
                                                    type="button"
                                                    className="provider-available-toggle"
                                                    aria-expanded={showAvailableExpanded}
                                                    aria-controls={availablePanelId}
                                                    onClick={() => {
                                                        setAvailableOpenOverride(!showAvailableExpanded);
                                                    }}
                                                >
                                                    <span className="provider-available-toggle-left">
                                                        <span className="provider-subhead">Available to connect</span>
                                                        <span className="provider-count-pill">{notConnected.length}</span>
                                                    </span>
                                                    <span className="provider-group-chevron" aria-hidden="true">
                                                        <ChevronIcon />
                                                    </span>
                                                </button>
                                                {showAvailableExpanded
                                                    ? (
                                                            <div id={availablePanelId} className="provider-available-list">
                                                                {notConnected.map(provider => (
                                                                    <div key={provider.id} className="provider-available-row">
                                                                        <span className="provider-row-name">{provider.label}</span>
                                                                        <button
                                                                            type="button"
                                                                            className="provider-connect-btn"
                                                                            aria-label={`Connect ${provider.label}`}
                                                                            onClick={() => {
                                                                                handleConnect(provider.id);
                                                                            }}
                                                                        >
                                                                            Connect
                                                                        </button>
                                                                    </div>
                                                                ))}
                                                            </div>
                                                        )
                                                    : null}
                                            </div>
                                        )}
                            </div>
                        )
                    : null}
            </section>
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
                currentModel={shortModelName(current.liveRuntime?.model ?? current.model, currentBrandLabel, current.modelOptions)}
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
            {problem === undefined ? null : <p className="provider-problem" role="alert">{problem}</p>}
        </div>
    );
}

export { ProviderPicker };
export type { ProviderPickerProps };
