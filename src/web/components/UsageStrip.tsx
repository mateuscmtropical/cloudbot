import type { ReactElement } from 'react';

import type { ChatContextUsage } from '../../shared/chatTypes.ts';
import { formatRuntimeBadge } from '../../shared/shortModelName.ts';
import { pickStripLimits, usageLevel } from '../usageText.ts';
import { useBotUsage } from '../useBotUsage.ts';
import type { BotUsage } from '../useBotUsage.ts';

interface UsageStripProps {
    botId: string;
    // The usage is read more often while the bot works.
    isRunning: boolean;
    // Goes up when the bot may run on another provider.
    changeCount: number;
    // Goes up when the model or effort changed without switching providers.
    refreshCount?: number | undefined;
    // Real context usage of the current chat or thread. Omitted when unknown.
    contextUsage?: ChatContextUsage | undefined;
    // Opens every limit of every provider.
    onOpen: () => void;
}

function providerHeading(label: string, activeModel: string | null | undefined, activeEffort: string | null | undefined): string {
    const badge = formatRuntimeBadge(activeModel, activeEffort);

    return badge === null ? label : `${label} ${badge}`;
}

function describeMissing(usage: BotUsage): string | undefined {
    if (usage === 'loading') {
        return 'Reading the plan usage...';
    }

    if (usage === 'failed') {
        return 'The plan usage could not be read';
    }

    if (usage.isDisconnected === true) {
        return `${usage.label} disconnected. Reconnect or switch provider.`;
    }

    if (usage.windows.length > 0) {
        return undefined;
    }

    const heading = providerHeading(usage.label, usage.activeModel, usage.activeEffort);

    return usage.hasSource ? `${heading}: the plan usage could not be read now` : `${heading} does not report its plan usage`;
}

function contextPercentOf(contextUsage: ChatContextUsage | undefined): number | undefined {
    if (contextUsage === undefined || contextUsage.windowTokens <= 0) {
        return undefined;
    }

    const rawPercent = (contextUsage.usedTokens / contextUsage.windowTokens) * 100;

    if (!Number.isFinite(rawPercent)) {
        return undefined;
    }

    const roundedPercent = Math.round(rawPercent);

    return Math.max(0, roundedPercent);
}

function ContextStripItem({ percent }: { percent: number }): ReactElement {
    return (
        <span className="usage-strip-limit" data-level={usageLevel(percent)}>
            <span>
                {'Context '}
                <span className="usage-strip-percent">{`${String(percent)}%`}</span>
            </span>
            <progress className="usage-bar" max={100} value={Math.min(100, percent)} aria-hidden="true" />
        </span>
    );
}

// How much of the plan the provider of this bot has used, in one line under the message box.
function UsageStrip({ botId, isRunning, changeCount, refreshCount = 0, contextUsage, onOpen }: UsageStripProps): ReactElement {
    const usage = useBotUsage(botId, isRunning, changeCount, refreshCount);
    const missing = describeMissing(usage);
    const contextPercent = typeof usage !== 'string' && usage.isDisconnected === true ? undefined : contextPercentOf(contextUsage);

    return (
        <button type="button" className="usage-strip" title="Show the plan usage" onClick={onOpen}>
            {missing !== undefined || typeof usage === 'string'
                ? (
                        <>
                            <span className="usage-strip-note">{missing}</span>
                            {usage !== 'loading' && contextPercent !== undefined ? <ContextStripItem percent={contextPercent} /> : null}
                        </>
                    )
                : (
                        <>
                            <span className="usage-strip-provider" title={providerHeading(usage.label, usage.activeModel, usage.activeEffort)}>
                                {usage.activeModel
                                    ? (
                                            <>
                                                <span className="usage-strip-brand">
                                                    {usage.label}
                                                    {' '}
                                                </span>
                                                {usage.activeModel}
                                                {usage.activeEffort ? <span className="usage-strip-effort">{` ${usage.activeEffort}`}</span> : null}
                                            </>
                                        )
                                    : providerHeading(usage.label, usage.activeModel, usage.activeEffort)}
                            </span>
                            {pickStripLimits(usage.windows)
                                .map(limit => (
                                    <span key={limit.label} className="usage-strip-limit" data-level={usageLevel(limit.usedPercent)}>
                                        <span>
                                            {`${limit.label} `}
                                            <span className="usage-strip-percent">{`${limit.usedPercent.toFixed(0)}%`}</span>
                                        </span>
                                        <progress className="usage-bar" max={100} value={Math.min(100, limit.usedPercent)} aria-hidden="true" />
                                    </span>
                                ))}
                            {contextPercent === undefined ? null : <ContextStripItem percent={contextPercent} />}
                        </>
                    )}
        </button>
    );
}

export { UsageStrip };
export type { UsageStripProps };
