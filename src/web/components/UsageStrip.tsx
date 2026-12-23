import type { ReactElement } from 'react';

import { pickStripLimits, usageLevel } from '../usageText.ts';
import { useBotUsage } from '../useBotUsage.ts';
import type { BotUsage } from '../useBotUsage.ts';

interface UsageStripProps {
    botId: string;
    // The usage is read more often while the bot works.
    isRunning: boolean;
    // Goes up when the bot may run on another provider.
    changeCount: number;
    // Opens every limit of every provider.
    onOpen: () => void;
}

function describeMissing(usage: BotUsage): string | undefined {
    if (usage === 'loading') {
        return 'Reading the plan usage...';
    }

    if (usage === 'failed') {
        return 'The plan usage could not be read';
    }

    if (usage.windows.length > 0) {
        return undefined;
    }

    return usage.hasSource ? `${usage.label}: the plan usage could not be read now` : `${usage.label} does not report its plan usage`;
}

// How much of the plan the provider of this bot has used, in one line under the message box.
function UsageStrip({ botId, isRunning, changeCount, onOpen }: UsageStripProps): ReactElement {
    const usage = useBotUsage(botId, isRunning, changeCount);
    const missing = describeMissing(usage);

    return (
        <button type="button" className="usage-strip" title="Show the plan usage" onClick={onOpen}>
            {missing !== undefined || typeof usage === 'string'
                ? <span>{missing}</span>
                : (
                        <>
                            <span className="usage-strip-provider">{usage.label}</span>
                            {pickStripLimits(usage.windows)
                                .map(limit => (
                                    <span key={limit.label} className="usage-strip-limit" data-level={usageLevel(limit.usedPercent)}>
                                        <span>
                                            {`${limit.label} `}
                                            <span className="usage-strip-percent">{`${String(Math.round(limit.usedPercent))}%`}</span>
                                        </span>
                                        <progress className="usage-bar" max={100} value={Math.min(100, limit.usedPercent)} aria-hidden="true" />
                                    </span>
                                ))}
                        </>
                    )}
        </button>
    );
}

export { UsageStrip };
export type { UsageStripProps };
