import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';

import type { ProviderUsageSummary } from '../../shared/providerTypes.ts';
import { getProviderUsage } from '../apiClient.ts';
import { groupWindows } from '../usageText.ts';
import { PopoverMenuSection } from './PopoverMenu.tsx';
import { UsageMeter } from './UsageMeter.tsx';

interface ProviderUsagePanelProps {
    // True while the menu is open. The CLIs are asked each time it opens, which can take several seconds.
    isOpen: boolean;
    // The provider the bot runs on. Its limits come first.
    currentProvider?: string | undefined;
}

type UsageState = 'loading' | 'ready' | 'failed';

// The limits of one provider in a card of their own.
function ProviderUsageCard({ summary }: { summary: ProviderUsageSummary }): ReactElement {
    if (summary.windows.length === 0) {
        return (
            <div className="usage-provider is-empty">
                <h4 className="usage-provider-name">{summary.label}</h4>
                <span className="usage-note">Not available for this provider</span>
            </div>
        );
    }

    return (
        <div className="usage-provider">
            <h4 className="usage-provider-name">{summary.label}</h4>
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
function ProviderUsagePanel({ isOpen, currentProvider }: ProviderUsagePanelProps): ReactElement {
    const [usage, setUsage] = useState<ProviderUsageSummary[]>([]);
    const [state, setState] = useState<UsageState>('loading');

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

    const shownUsage = [...usage.filter(summary => summary.provider === currentProvider), ...usage.filter(summary => summary.provider !== currentProvider)];

    return (
        <PopoverMenuSection title="Plan usage">
            {state === 'loading' && usage.length === 0 ? <p className="provider-note">Loading...</p> : null}
            {state === 'failed' && usage.length === 0 ? <p className="provider-note">The plan usage could not be loaded.</p> : null}
            {shownUsage.map(summary => <ProviderUsageCard key={summary.provider} summary={summary} />)}
        </PopoverMenuSection>
    );
}

export { ProviderUsagePanel };
export type { ProviderUsagePanelProps };
