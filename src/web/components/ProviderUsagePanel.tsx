import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';

import type { ProviderUsageSummary } from '../../shared/providerTypes.ts';
import { formatRuntimeBadge } from '../../shared/shortModelName.ts';
import { getProviderUsage } from '../apiClient.ts';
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

// How much of the plan limits each connected provider reports as used, like the usage screen of its own CLI.
function ProviderUsagePanel({ isOpen, currentProvider, currentModel, currentEffort, usageRequestId = 0 }: ProviderUsagePanelProps): ReactElement {
    const [usage, setUsage] = useState<ProviderUsageSummary[]>([]);
    const [state, setState] = useState<UsageState>('loading');
    const sectionRef = useRef<HTMLElement>(null);

    useEffect(() => {
        if (!isOpen) {
            return undefined;
        }

        let isCurrent = true;

        getProviderUsage()
            .then((loaded) => {
                if (isCurrent) {
                    setUsage(loaded);
                    setState('ready');
                }
            })
            .catch(() => {
                if (isCurrent) {
                    setState('failed');
                }
            });

        return () => {
            isCurrent = false;
        };
    }, [isOpen]);

    // The menu is already on screen here, since both props change in one render.
    useEffect(() => {
        if (usageRequestId > 0) {
            sectionRef.current?.scrollIntoView({ block: 'start' });
        }
    }, [usageRequestId]);

    const shownUsage = [...usage.filter(summary => summary.provider === currentProvider), ...usage.filter(summary => summary.provider !== currentProvider)];
    const currentBadge = formatRuntimeBadge(currentModel, currentEffort);

    return (
        <PopoverMenuSection ref={sectionRef} title="Plan usage">
            {state === 'loading' && usage.length === 0 ? <p className="provider-note">Loading...</p> : null}
            {state === 'failed' && usage.length === 0 ? <p className="provider-note">The plan usage could not be loaded.</p> : null}
            {shownUsage.map(summary => <ProviderUsageCard key={summary.provider} summary={summary} badge={summary.provider === currentProvider ? currentBadge : undefined} />)}
        </PopoverMenuSection>
    );
}

export { ProviderUsagePanel };
export type { ProviderUsagePanelProps };
