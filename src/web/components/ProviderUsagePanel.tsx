import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';

import type { ProviderUsageStreamPlanEvent, ProviderUsageSummary } from '../../shared/providerTypes.ts';
import { formatRuntimeBadge } from '../../shared/shortModelName.ts';
import { getProviderUsage, streamProviderUsage } from '../apiClient.ts';
import { groupWindows } from '../usageText.ts';
import { PopoverMenuSection } from './PopoverMenu.tsx';
import { UsageMeter } from './UsageMeter.tsx';

interface ProviderUsagePanelProps {
    // True while the menu is open. The CLIs are asked each time it opens, which can take several seconds.
    isOpen: boolean;
    // The provider the bot runs on. Its limits come first.
    currentProvider?: string | undefined;
    // Short model and effort currently active on the bot's provider (from live runtime, or saved choice before first turn).
    currentModel?: string | null | undefined;
    currentEffort?: string | null | undefined;
    // Goes up each time the owner asks for the usage from the chat. The menu then opens on this section.
    usageRequestId?: number | undefined;
}

type UsageState = 'loading' | 'ready' | 'failed';
type PlannedUsageProvider = ProviderUsageStreamPlanEvent['providers'][number];

// The limits of one provider in a card of their own.
function ProviderUsageCard({ summary, badge }: { summary: ProviderUsageSummary; badge?: string | null | undefined }): ReactElement {
    const heading = badge === null || badge === undefined ? summary.label : `${summary.label} ${badge}`;

    if (summary.windows.length === 0) {
        return (
            <div className="usage-provider is-empty">
                <h4 className="usage-provider-name">{heading}</h4>
                <span className="usage-note">{summary.hasSource ? 'Could not be read now' : 'Not available for this provider'}</span>
            </div>
        );
    }

    return (
        <div className="usage-provider">
            <h4 className="usage-provider-name">{heading}</h4>
            {groupWindows(summary.windows)
                .map(group => (
                    <div key={group.title ?? ''} className="usage-group">
                        {group.title === null ? null : <span className="usage-group-title">{group.title}</span>}
                        {group.limits.map(({ label, window }) => <UsageMeter key={window.label} window={window} label={label} accessibleLabel={`${summary.label} ${window.label}`} />)}
                    </div>
                ))}
        </div>
    );
}

// Placeholder card shown for a connected provider while its usage CLI is still running.
function ProviderUsageLoadingCard({ provider, badge }: { provider: PlannedUsageProvider; badge?: string | null | undefined }): ReactElement {
    const heading = badge === null || badge === undefined ? provider.label : `${provider.label} ${badge}`;

    return (
        <div className="usage-provider is-empty is-loading" aria-busy="true">
            <h4 className="usage-provider-name">{heading}</h4>
            <span className="usage-note">Reading...</span>
        </div>
    );
}

function upsertUsage(current: ProviderUsageSummary[], incoming: ProviderUsageSummary): ProviderUsageSummary[] {
    const existingIndex = current.findIndex(item => item.provider === incoming.provider);

    if (existingIndex === -1) {
        return [...current, incoming];
    }

    return current.map((item, index) => (index === existingIndex ? incoming : item));
}

// How much of the plan limits each connected provider reports as used, like the usage screen of its own CLI.
function ProviderUsagePanel({ isOpen, currentProvider, currentModel, currentEffort, usageRequestId = 0 }: ProviderUsagePanelProps): ReactElement {
    const [usage, setUsage] = useState<ProviderUsageSummary[]>([]);
    const [planned, setPlanned] = useState<PlannedUsageProvider[]>([]);
    const [state, setState] = useState<UsageState>('loading');
    const [reloadCount, setReloadCount] = useState(0);
    const sectionRef = useRef<HTMLElement>(null);

    useEffect(() => {
        if (!isOpen) {
            return undefined;
        }

        let isCurrent = true;
        const shouldRefresh = reloadCount > 0;

        if (typeof streamProviderUsage === 'function') {
            let receivedPlan = false;
            let receivedAny = false;

            const cancel = streamProviderUsage({
                onPlan: (plan) => {
                    if (!isCurrent) {
                        return;
                    }

                    receivedPlan = true;
                    setPlanned(plan.providers);
                    // Drop cards for providers that are no longer connected while keeping existing ones fresh.
                    const allowedIds = plan.providers.map(item => item.provider);
                    const allowed = new Set(allowedIds);

                    setUsage(current => current.filter(item => allowed.has(item.provider)));
                },
                onUsage: (summary) => {
                    if (!isCurrent) {
                        return;
                    }

                    receivedAny = true;
                    setUsage(current => upsertUsage(current, summary));
                },
                onDone: () => {
                    if (!isCurrent) {
                        return;
                    }

                    setPlanned([]);
                    setState('ready');
                },
                onError: () => {
                    if (!isCurrent) {
                        return;
                    }

                    setPlanned([]);
                    if (!receivedPlan && !receivedAny) {
                        setState('failed');
                    } else {
                        setState('ready');
                    }
                },
            }, currentProvider, shouldRefresh ? { refresh: true } : undefined);

            return () => {
                isCurrent = false;
                cancel();
                setPlanned([]);
            };
        }

        getProviderUsage()
            .then((loaded) => {
                if (isCurrent) {
                    setUsage(loaded);
                    setPlanned([]);
                    setState('ready');
                }
            })
            .catch(() => {
                if (isCurrent) {
                    setPlanned([]);
                    setState('failed');
                }
            });

        return () => {
            isCurrent = false;
            setPlanned([]);
        };
    }, [isOpen, currentProvider, reloadCount]);

    // The menu is already on screen here, since both props change in one render.
    useEffect(() => {
        if (usageRequestId > 0) {
            sectionRef.current?.scrollIntoView({ block: 'start' });
        }
    }, [usageRequestId]);

    const loadedEntries = usage.map(summary => [summary.provider, summary] as const);
    const loadedByProvider = new Map(loadedEntries);
    const orderedPlanned = [
        ...planned.filter(item => item.provider === currentProvider),
        ...planned.filter(item => item.provider !== currentProvider),
    ];
    const shownUsage = [
        ...usage.filter(summary => summary.provider === currentProvider),
        ...usage.filter(summary => summary.provider !== currentProvider),
    ];
    const pendingProviders = orderedPlanned.filter(item => !loadedByProvider.has(item.provider));
    const currentBadge = formatRuntimeBadge(currentModel, currentEffort);
    const hasFailedCard = shownUsage.some(summary => summary.hasSource && summary.windows.length === 0);

    return (
        <PopoverMenuSection ref={sectionRef} title="Plan usage">
            {state === 'loading' && shownUsage.length === 0 && pendingProviders.length === 0 ? <p className="provider-note">Loading...</p> : null}
            {state === 'failed' && shownUsage.length === 0
                ? (
                        <div className="usage-retry-row">
                            <p className="provider-note">The plan usage could not be loaded.</p>
                            <button
                                type="button"
                                className="provider-quiet-btn"
                                onClick={() => {
                                    setState('loading');
                                    setReloadCount(count => count + 1);
                                }}
                            >
                                Retry
                            </button>
                        </div>
                    )
                : null}
            {orderedPlanned.length > 0
                ? orderedPlanned.map((plannedItem) => {
                        const loaded = loadedByProvider.get(plannedItem.provider);
                        const badge = plannedItem.provider === currentProvider ? currentBadge : undefined;

                        return loaded === undefined
                            ? <ProviderUsageLoadingCard key={plannedItem.provider} provider={plannedItem} badge={badge} />
                            : <ProviderUsageCard key={loaded.provider} summary={loaded} badge={badge} />;
                    })
                : shownUsage.map(summary => (
                        <ProviderUsageCard
                            key={summary.provider}
                            summary={summary}
                            badge={summary.provider === currentProvider ? currentBadge : undefined}
                        />
                    ))}
            {state === 'ready' && hasFailedCard
                ? (
                        <div className="usage-retry-row">
                            <button
                                type="button"
                                className="provider-quiet-btn"
                                onClick={() => {
                                    setState('loading');
                                    setReloadCount(count => count + 1);
                                }}
                            >
                                Try again
                            </button>
                        </div>
                    )
                : null}
        </PopoverMenuSection>
    );
}

export { ProviderUsagePanel };
export type { ProviderUsagePanelProps };
