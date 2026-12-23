import type { ProviderUsageWindow } from '../shared/providerTypes.ts';

// How close a limit is to its end. The bar takes its color from it.
type UsageLevel = 'normal' | 'high' | 'critical';

interface UsageGroup {
    // The models a set of limits belongs to, or null when the limits stand on their own.
    title: string | null;
    limits: { label: string; window: ProviderUsageWindow }[];
}

// One limit as the line under the message box shows it.
interface StripLimit {
    label: string;
    usedPercent: number;
}

const STRIP_FIXED_LIMITS = 2;
const HIGH_PERCENT = 75;
const CRITICAL_PERCENT = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
const DAYS_NAMED_BY_WEEKDAY = 6;
const GROUP_SEPARATOR = ': ';

const TIME_FORMAT: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' };
const WEEKDAY_FORMAT: Intl.DateTimeFormatOptions = { weekday: 'short', ...TIME_FORMAT };
const DATE_FORMAT: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', ...TIME_FORMAT };

function usageLevel(usedPercent: number): UsageLevel {
    if (usedPercent >= CRITICAL_PERCENT) {
        return 'critical';
    }

    return usedPercent >= HIGH_PERCENT ? 'high' : 'normal';
}

// The time alone for today, the weekday in the next days, and the date for anything further away or already past.
function pickResetFormat(resetDate: Date, now: Date): Intl.DateTimeFormatOptions {
    if (resetDate.toDateString() === now.toDateString()) {
        return TIME_FORMAT;
    }

    const distanceMs = resetDate.getTime() - now.getTime();

    return distanceMs > 0 && distanceMs < DAYS_NAMED_BY_WEEKDAY * DAY_MS ? WEEKDAY_FORMAT : DATE_FORMAT;
}

// The names a narrow line has room for. "Week (Fable)" is the week of one model, so its name is enough next to "Week".
function shortenLabel(label: string): string {
    const model = /^Week \((?!all models)(.+)\)$/.exec(label)?.[1];

    return model ?? label.replace(/^(?:Week \(all models\)|Weekly limit)$/, 'Week')
        .replace(/ limit$/, '')
        .replace(/^(\d+) hour$/, '$1h')
        .replace(/^Premium requests$/, 'Premium');
}

// The limits for one line in the chat. Sets of models with the same limits show once, with the one used most, and beyond
// three limits only the most used of the rest stays. The menu has them all.
function pickStripLimits(windows: ProviderUsageWindow[]): StripLimit[] {
    const limits = groupWindows(windows)
        .flatMap(group => group.limits)
        .map(({ label, window }) => ({ label: shortenLabel(label), usedPercent: window.usedPercent }));
    const mostUsed = limits.filter((limit, index) => !limits.some((other, otherIndex) => other.label === limit.label
        && (other.usedPercent > limit.usedPercent || (other.usedPercent === limit.usedPercent && otherIndex < index))));
    const rest = mostUsed.slice(STRIP_FIXED_LIMITS);
    const highestOfRest = Math.max(...rest.map(limit => limit.usedPercent));
    const lastShown = rest.find(limit => limit.usedPercent === highestOfRest);

    return [...mostUsed.slice(0, STRIP_FIXED_LIMITS), ...(lastShown === undefined ? [] : [lastShown])];
}

function describeReset(window: ProviderUsageWindow, now: Date): string | null {
    if (window.resetsAt !== null) {
        const resetDate = new Date(window.resetsAt);
        const format = pickResetFormat(resetDate, now);

        return `Resets ${resetDate.toLocaleString([], format)}`;
    }

    return window.resetsText === null ? null : `Resets ${window.resetsText}`;
}

// Gemini reports the same limits once for each set of models, as "Gemini 3 models: Weekly limit". The set becomes a title.
function groupWindows(windows: ProviderUsageWindow[]): UsageGroup[] {
    return windows.reduce<UsageGroup[]>((groups, window) => {
        const separatorIndex = window.label.indexOf(GROUP_SEPARATOR);
        const title = separatorIndex === -1 ? null : window.label.slice(0, separatorIndex);
        const label = separatorIndex === -1 ? window.label : window.label.slice(separatorIndex + GROUP_SEPARATOR.length);
        const lastGroup = groups.at(-1);

        if (lastGroup?.title === title) {
            lastGroup.limits.push({ label, window });

            return groups;
        }

        return [...groups, { title, limits: [{ label, window }] }];
    }, []);
}

export { describeReset, groupWindows, pickStripLimits, usageLevel };
export type { UsageGroup, UsageLevel };
