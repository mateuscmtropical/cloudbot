import { useCallback, useEffect, useState } from 'react';
import type { ReactElement } from 'react';

import type {
    BotMemoryMaintenanceSummary,
    MemoryProfileEntry,
    MemorySettingsOverview,
} from '../../shared/memorySettingsTypes.ts';
import {
    RequestFailedError,
    deleteMemoryProfileEntry,
    getMemorySettings,
    runMemoryMaintenance,
    saveMemoryProfileDoNotRecord,
    updateMemorySettings,
} from '../apiClient.ts';
import { Button } from './Button.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { Field } from './Field.tsx';
import { ListGroup } from './ListGroup.tsx';
import { ListRow } from './ListRow.tsx';
import { PanelHeader } from './PanelHeader.tsx';
import { Switch } from './Switch.tsx';

interface MemorySettingsPanelProps {
    onClose: () => void;
}

function formatDateTime(iso: string): string {
    const parsed = new Date(iso);
    const parsedTime = parsed.getTime();

    if (Number.isNaN(parsedTime)) {
        return iso;
    }

    return parsed.toLocaleString();
}

function readRequestError(error: unknown, fallback: string): string {
    if (error instanceof RequestFailedError && error.serverMessage !== undefined) {
        return error.serverMessage;
    }

    return fallback;
}

function parseBlocklistText(text: string): string[] {
    return text.split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line !== '');
}

function describeBotReport(bot: BotMemoryMaintenanceSummary): string {
    const parts: string[] = [];

    if (bot.lintFindings.length > 0) {
        parts.push(`${String(bot.lintFindings.length)} lint`);
    }

    const sweepCandidates = bot.sweep.evictedCount + bot.sweep.compactedCount + bot.sweep.mergedCount + bot.sweep.expiredCount;

    if (sweepCandidates > 0) {
        parts.push(`${String(sweepCandidates)} stale candidates`);
    }

    if (bot.sweep.observationsPrunable > 0) {
        parts.push(`${String(bot.sweep.observationsPrunable)} old observations`);
    }

    return parts.length === 0 ? 'Clean' : parts.join(', ');
}

function MemorySettingsPanel({ onClose }: MemorySettingsPanelProps): ReactElement {
    const [overview, setOverview] = useState<MemorySettingsOverview | undefined>(undefined);
    const [isUnavailable, setIsUnavailable] = useState(false);
    const [problem, setProblem] = useState<string | undefined>(undefined);
    const [notice, setNotice] = useState<string | undefined>(undefined);
    const [retentionDraft, setRetentionDraft] = useState('90');
    const [doNotRecordDraft, setDoNotRecordDraft] = useState('');
    const [isSavingSettings, setIsSavingSettings] = useState(false);
    const [isSavingProfile, setIsSavingProfile] = useState(false);
    const [isRunningCheck, setIsRunningCheck] = useState(false);
    const [pendingDeleteEntry, setPendingDeleteEntry] = useState<MemoryProfileEntry | undefined>(undefined);

    const applyLoadedOverview = useCallback((loaded: MemorySettingsOverview): void => {
        const retentionText = String(loaded.observationRetentionDays);

        setOverview(loaded);
        setRetentionDraft(retentionText);

        if (loaded.profile.unavailableReason === undefined) {
            const doNotRecordText = loaded.profile.doNotRecord.join('\n');

            setDoNotRecordDraft(doNotRecordText);
        }

        setIsUnavailable(false);
        setProblem(undefined);
    }, []);

    useEffect(() => {
        let isCurrent = true;

        getMemorySettings()
            .then((loaded) => {
                if (isCurrent) {
                    applyLoadedOverview(loaded);
                }
            })
            .catch((error: unknown) => {
                if (!isCurrent) {
                    return;
                }

                if (error instanceof RequestFailedError && error.status === 404) {
                    setIsUnavailable(true);
                    setProblem(undefined);

                    return;
                }

                const errorMessage = readRequestError(error, 'Could not load memory settings.');

                setProblem(errorMessage);
            });

        return () => {
            isCurrent = false;
        };
    }, [applyLoadedOverview]);

    function handleToggleBotCapture(botId: string, enabled: boolean): void {
        setIsSavingSettings(true);
        setProblem(undefined);
        setNotice(undefined);
        updateMemorySettings({ botCapture: { botId, enabled } })
            .then((updated) => {
                setOverview(updated);
                setIsUnavailable(false);
                setProblem(undefined);
                setNotice(enabled ? 'Automatic capture turned on.' : 'Automatic capture turned off.');
            })
            .catch((error: unknown) => {
                const errorMessage = readRequestError(error, 'Could not update capture setting.');

                setProblem(errorMessage);
            })
            .finally(() => {
                setIsSavingSettings(false);
            });
    }

    function handleSaveRetention(): void {
        const trimmedDraft = retentionDraft.trim();
        const parsed = trimmedDraft === '' ? Number.NaN : Number(trimmedDraft);

        if (!Number.isInteger(parsed) || (parsed !== 0 && (parsed < 7 || parsed > 3650))) {
            setProblem('Enter 0 (off) or a whole number between 7 and 3650 days.');

            return;
        }

        setIsSavingSettings(true);
        setProblem(undefined);
        setNotice(undefined);
        updateMemorySettings({ observationRetentionDays: parsed })
            .then((updated) => {
                const retentionText = String(updated.observationRetentionDays);

                setOverview(updated);
                setRetentionDraft(retentionText);
                setIsUnavailable(false);
                setProblem(undefined);
                setNotice(parsed === 0
                    ? 'Raw observation pruning turned off.'
                    : `Raw observation retention saved (${String(parsed)} days).`);
            })
            .catch((error: unknown) => {
                const errorMessage = readRequestError(error, 'Could not update retention days.');

                setProblem(errorMessage);
            })
            .finally(() => {
                setIsSavingSettings(false);
            });
    }

    function handleSaveDoNotRecord(): void {
        const rules = parseBlocklistText(doNotRecordDraft);

        setIsSavingProfile(true);
        setProblem(undefined);
        setNotice(undefined);
        saveMemoryProfileDoNotRecord(rules)
            .then((profile) => {
                const doNotRecordText = profile.doNotRecord.join('\n');

                setOverview(previous => (previous === undefined ? undefined : { ...previous, profile }));
                setDoNotRecordDraft(doNotRecordText);
                setNotice('Profile blocklist saved.');
            })
            .catch((error: unknown) => {
                const errorMessage = readRequestError(error, 'Could not save the profile blocklist.');

                setProblem(errorMessage);
            })
            .finally(() => {
                setIsSavingProfile(false);
            });
    }

    function confirmDeleteEntry(): void {
        if (pendingDeleteEntry === undefined) {
            return;
        }

        const entry = pendingDeleteEntry;

        setIsSavingProfile(true);
        setProblem(undefined);
        setNotice(undefined);
        deleteMemoryProfileEntry(entry.path)
            .then((profile) => {
                setOverview(previous => (previous === undefined ? undefined : { ...previous, profile }));
                setPendingDeleteEntry(undefined);
                setNotice('Profile entry removed.');
            })
            .catch((error: unknown) => {
                const errorMessage = readRequestError(error, 'Could not remove that profile entry.');

                setProblem(errorMessage);
            })
            .finally(() => {
                setIsSavingProfile(false);
            });
    }

    function handleRunMaintenance(): void {
        setIsRunningCheck(true);
        setProblem(undefined);
        setNotice(undefined);
        runMemoryMaintenance()
            .then((report) => {
                setOverview(previous => (previous === undefined ? undefined : { ...previous, lastMaintenanceReport: report }));
                setNotice(report.hasActionableItems
                    ? 'Health check finished with items to review. Nothing was deleted.'
                    : 'Health check finished. No memory issues found.');
            })
            .catch((error: unknown) => {
                const errorMessage = readRequestError(error, 'Could not run the memory health check.');

                setProblem(errorMessage);
            })
            .finally(() => {
                setIsRunningCheck(false);
            });
    }

    const canManage = overview?.canManage === true;
    const report = overview?.lastMaintenanceReport;

    return (
        <section className="people-panel" aria-labelledby="memory-settings-title">
            <PanelHeader
                className="people-panel-header settings-page-header"
                closeLabel="Close memory settings"
                onClose={onClose}
                title="Memory settings"
                titleId="memory-settings-title"
                description="Automatic session capture, owner profile controls and report-only health checks."
            />

            <div className="account-panel-content">
                {isUnavailable
                    ? <p className="settings-help-text" role="status">Long-term memory (ai-memory) is turned off on this server.</p>
                    : null}

                {overview === undefined && !isUnavailable && problem === undefined
                    ? <p className="settings-help-text" role="status">Loading...</p>
                    : null}

                {notice === undefined ? null : <p className="settings-help-text" role="status">{notice}</p>}
                {problem === undefined ? null : <p className="settings-error" role="alert">{problem}</p>}

                {overview === undefined
                    ? null
                    : (
                            <>
                                <div className="settings-section">
                                    <ListGroup label="Automatic capture" ariaLabel="Automatic capture per bot">
                                        {overview.bots.length === 0
                                            ? <ListRow title="No bots found." />
                                            : overview.bots.map(bot => (
                                                    <ListRow
                                                        key={bot.botId}
                                                        title={bot.botName}
                                                        description="Record sanitized turns and automatic handoffs for this bot."
                                                        trailingControl={(
                                                            <Switch
                                                                label={`Automatic capture for ${bot.botName}`}
                                                                checked={bot.captureEnabled}
                                                                disabled={!canManage || isSavingSettings}
                                                                onChange={(event) => {
                                                                    handleToggleBotCapture(bot.botId, event.target.checked);
                                                                }}
                                                            />
                                                        )}
                                                    />
                                                ))}
                                    </ListGroup>
                                    <p className="settings-help-text">
                                        Secrets, tokens, card or ID numbers and sensitive tool outputs are filtered out before capture. Helper turns are never captured.
                                    </p>
                                </div>

                                <div className="settings-section">
                                    <Field label="Raw observation retention (days, 0 = keep all)">
                                        <input
                                            type="number"
                                            min={0}
                                            max={3650}
                                            value={retentionDraft}
                                            disabled={!canManage || isSavingSettings}
                                            onChange={(event) => {
                                                setRetentionDraft(event.target.value);
                                            }}
                                        />
                                    </Field>
                                    {canManage
                                        ? (
                                                <div className="bot-edit-actions">
                                                    <Button
                                                        onClick={handleSaveRetention}
                                                        disabled={isSavingSettings}
                                                    >
                                                        {isSavingSettings ? 'Saving...' : 'Save retention'}
                                                    </Button>
                                                </div>
                                            )
                                        : null}
                                    <p className="settings-help-text">
                                        Applies only to raw observations of sessions that are already consolidated. Durable wiki pages are never deleted automatically.
                                    </p>
                                </div>

                                <div className="settings-section">
                                    <ListGroup label="Owner profile" ariaLabel="Owner profile entries">
                                        {overview.profile.isGroup
                                            ? <ListRow title="Off in shared groups" description={overview.profile.unavailableReason} />
                                            : overview.profile.unavailableReason !== undefined
                                                ? <ListRow title="Profile unavailable" description={overview.profile.unavailableReason} />
                                                : overview.profile.entries.length === 0
                                                    ? <ListRow title="No learned profile entries yet." description="General preferences appear here after repeated interactive sessions." />
                                                    : overview.profile.entries.map(entry => (
                                                            <ListRow
                                                                key={entry.path}
                                                                title={entry.statement}
                                                                description={entry.category}
                                                                trailingControl={canManage
                                                                    ? (
                                                                            <Button
                                                                                disabled={isSavingProfile}
                                                                                onClick={() => {
                                                                                    setPendingDeleteEntry(entry);
                                                                                }}
                                                                            >
                                                                                Forget
                                                                            </Button>
                                                                        )
                                                                    : undefined}
                                                            />
                                                        ))}
                                    </ListGroup>
                                    {!overview.profile.isGroup && canManage
                                        ? (
                                                <>
                                                    <Field label="Do not record (one topic or phrase per line)">
                                                        <textarea
                                                            className="memory-edit-text"
                                                            rows={4}
                                                            value={doNotRecordDraft}
                                                            disabled={isSavingProfile || overview.profile.unavailableReason !== undefined}
                                                            onChange={(event) => {
                                                                setDoNotRecordDraft(event.target.value);
                                                            }}
                                                        />
                                                    </Field>
                                                    <div className="bot-edit-actions">
                                                        <Button
                                                            onClick={handleSaveDoNotRecord}
                                                            disabled={isSavingProfile || overview.profile.unavailableReason !== undefined}
                                                        >
                                                            {isSavingProfile ? 'Saving...' : 'Save blocklist'}
                                                        </Button>
                                                    </div>
                                                </>
                                            )
                                        : null}
                                </div>

                                <div className="settings-section">
                                    <ListGroup label="Memory health report" ariaLabel="Memory health report">
                                        {report === undefined
                                            ? <ListRow title="No report yet." description="Weekly checks run deterministically and never delete pages." />
                                            : (
                                                    <>
                                                        <ListRow
                                                            title={`Last checked ${formatDateTime(report.ranAt)}`}
                                                            description={`${String(report.totalLintFindings)} lint issues, ${String(report.totalSweepCandidates)} stale page candidates (dry run).`}
                                                        />
                                                        {report.bots.map(bot => (
                                                            <ListRow
                                                                key={bot.botId}
                                                                title={bot.botName}
                                                                value={describeBotReport(bot)}
                                                                description={bot.lintFindings[0]?.message}
                                                            />
                                                        ))}
                                                    </>
                                                )}
                                    </ListGroup>
                                    {canManage
                                        ? (
                                                <div className="bot-edit-actions">
                                                    <Button
                                                        onClick={handleRunMaintenance}
                                                        disabled={isRunningCheck || !overview.isServiceReady}
                                                    >
                                                        {isRunningCheck ? 'Checking...' : 'Run check now'}
                                                    </Button>
                                                </div>
                                            )
                                        : null}
                                    <p className="settings-help-text">
                                        Report only. Scheduled checks use deterministic lint and dry-run cleanup without a paid API key and never delete durable pages.
                                    </p>
                                </div>
                            </>
                        )}
            </div>

            {pendingDeleteEntry === undefined
                ? null
                : (
                        <ConfirmDialog
                            title="Forget profile item?"
                            message={pendingDeleteEntry.statement}
                            confirmLabel="Forget"
                            busyLabel="Removing..."
                            isBusy={isSavingProfile}
                            onConfirm={confirmDeleteEntry}
                            onCancel={() => {
                                if (!isSavingProfile) {
                                    setPendingDeleteEntry(undefined);
                                }
                            }}
                        />
                    )}
        </section>
    );
}

export { MemorySettingsPanel };
export type { MemorySettingsPanelProps };
