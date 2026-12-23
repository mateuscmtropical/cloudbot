import { describe, expect, it } from 'vitest';

import type { ProviderUsageWindow } from '../shared/providerTypes.ts';
import { describeReset, groupWindows, pickStripLimits, usageLevel } from './usageText.ts';

const now = new Date(2027, 0, 4, 9, 0);

function resetText(resetDate: Date): string | null {
    return describeReset({ label: 'Session', usedPercent: 1, resetsAt: resetDate.getTime(), resetsText: null }, now);
}

describe('describeReset', () => {
    it('gives the time alone for today', () => {
        const later = new Date(2027, 0, 4, 20, 30);

        expect(resetText(later))
            .toBe(`Resets ${later.toLocaleString([], { hour: 'numeric', minute: '2-digit' })}`);
    });

    it('names the weekday in the next days and the date after that', () => {
        const soon = new Date(2027, 0, 7, 18, 0);
        const nextWeek = new Date(2027, 0, 11, 8, 0);

        expect(resetText(soon))
            .toBe(`Resets ${soon.toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`);
        expect(resetText(nextWeek))
            .toBe(`Resets ${nextWeek.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`);
    });

    it('keeps the text of a CLI that gives no time, and nothing without one', () => {
        expect(describeReset({ label: 'Session', usedPercent: 1, resetsAt: null, resetsText: 'Nov 7, 11pm' }, now))
            .toBe('Resets Nov 7, 11pm');
        expect(describeReset({ label: 'Session', usedPercent: 1, resetsAt: null, resetsText: null }, now))
            .toBeNull();
    });
});

describe('usageLevel', () => {
    it('warns from 75 percent and again from 90', () => {
        expect([0, 74.9, 75, 89.9, 90, 100].map(usageLevel))
            .toEqual(['normal', 'normal', 'high', 'high', 'critical', 'critical']);
    });
});

describe('pickStripLimits', () => {
    const limit = (label: string, usedPercent: number): ProviderUsageWindow => ({ label, usedPercent, resetsAt: null, resetsText: null });

    it('gives short names', () => {
        const names = ['Session', 'Week (all models)', 'Week (Fable)', 'Weekly limit', '5 hour limit', 'Premium requests', '30 day limit'];

        expect(names.map(name => pickStripLimits([limit(name, 1)])[0]?.label))
            .toEqual(['Session', 'Week', 'Fable', 'Week', '5h', 'Premium', '30 day']);
    });

    it('shows a limit that two sets of models have once, with the higher number', () => {
        expect(pickStripLimits([limit('Pro: 5 hour limit', 10), limit('Pro: Weekly limit', 30), limit('Flash: 5 hour limit', 60), limit('Flash: Weekly limit', 30)]))
            .toEqual([{ label: 'Week', usedPercent: 30 }, { label: '5h', usedPercent: 60 }]);
    });

    it('keeps the first two limits and the most used of the others', () => {
        expect(pickStripLimits([limit('Session', 5), limit('Week (all models)', 6), limit('Week (Opus)', 7), limit('Week (Fable)', 95), limit('Extra usage', 8)])
            .map(({ label }) => label))
            .toEqual(['Session', 'Week', 'Fable']);
        expect(pickStripLimits([]))
            .toEqual([]);
    });
});

describe('groupWindows', () => {
    it('groups limits by the models in front of their name', () => {
        const limit = (label: string): ProviderUsageWindow => ({ label, usedPercent: 1, resetsAt: null, resetsText: null });
        const groups = groupWindows([limit('Pro: Weekly limit'), limit('Pro: 5 hour limit'), limit('Flash: Weekly limit'), limit('Session')]);

        expect(groups.map(group => [group.title, group.limits.map(({ label }) => label)]))
            .toEqual([['Pro', ['Weekly limit', '5 hour limit']], ['Flash', ['Weekly limit']], [null, ['Session']]]);
    });
});
