import type { ReactElement } from 'react';

import type { ProviderUsageWindow } from '../../shared/providerTypes.ts';
import { describeReset, usageLevel } from '../usageText.ts';

interface UsageMeterProps {
    window: ProviderUsageWindow;
    // The name on screen. A limit under a group title leaves the group out.
    label: string;
    // The name a screen reader says, with the provider in it.
    accessibleLabel: string;
}

// One plan limit: its name, how much is used, a bar and when it starts again.
function UsageMeter({ window, label, accessibleLabel }: UsageMeterProps): ReactElement {
    const reset = describeReset(window, new Date());

    return (
        <div className="usage-window" data-level={usageLevel(window.usedPercent)}>
            <div className="usage-window-head">
                <span className="usage-window-label">{label}</span>
                <span className="usage-window-percent">{`${String(window.usedPercent)}% used`}</span>
            </div>
            <progress className="usage-bar" max={100} value={Math.min(100, window.usedPercent)} aria-label={accessibleLabel} />
            {reset === null ? null : <span className="usage-note">{reset}</span>}
        </div>
    );
}

export { UsageMeter };
export type { UsageMeterProps };
