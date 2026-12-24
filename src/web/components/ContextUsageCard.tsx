import type { ReactElement } from 'react';

import type { ChatContextUsage } from '../../shared/chatTypes.ts';
import { formatTokenCount } from '../formatTokens.ts';
import { usageLevel } from '../usageText.ts';
import { PopoverMenuSection } from './PopoverMenu.tsx';

interface ContextUsageCardProps {
    contextUsage?: ChatContextUsage | undefined;
}

// Shows the real context usage of the active chat next to plan usage, with the same meter look.
function ContextUsageCard({ contextUsage }: ContextUsageCardProps): ReactElement {
    if (contextUsage === undefined || contextUsage.windowTokens <= 0) {
        return (
            <PopoverMenuSection title="Context">
                <div className="usage-provider is-empty">
                    <h4 className="usage-provider-name">Main chat</h4>
                    <span className="usage-note">Not available</span>
                </div>
            </PopoverMenuSection>
        );
    }

    const rawPercent = (contextUsage.usedTokens / contextUsage.windowTokens) * 100;
    const roundedPercent = Math.round(rawPercent);
    const usedPercent = Math.max(0, roundedPercent);
    const usedText = formatTokenCount(contextUsage.usedTokens);
    const windowText = formatTokenCount(contextUsage.windowTokens);

    return (
        <PopoverMenuSection title="Context">
            <div className="usage-provider">
                <div className="usage-window" data-level={usageLevel(usedPercent)}>
                    <div className="usage-window-head">
                        <span className="usage-window-label">Main chat</span>
                        <span className="usage-window-percent">{`${String(usedPercent)}% used`}</span>
                    </div>
                    <progress className="usage-bar" max={100} value={Math.min(100, usedPercent)} aria-label="Main chat context" />
                    <span className="usage-note">{`${usedText} / ${windowText} tokens`}</span>
                </div>
            </div>
        </PopoverMenuSection>
    );
}

export { ContextUsageCard };
export type { ContextUsageCardProps };
