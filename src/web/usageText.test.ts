import { describe, expect, it } from 'vitest';

import type { ProviderUsageWindow } from '../shared/providerTypes.ts';
import { describeReset, groupWindows, usageLevel } from './usageText.ts';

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

describe('groupWindows', () => {
    it('groups limits by the models in front of their name', () => {
        const limit = (label: string): ProviderUsageWindow => ({ label, usedPercent: 1, resetsAt: null, resetsText: null });
        const groups = groupWindows([limit('Pro: Weekly limit'), limit('Pro: 5 hour limit'), limit('Flash: Weekly limit'), limit('Session')]);

        expect(groups.map(group => [group.title, group.limits.map(({ label }) => label)]))
            .toEqual([['Pro', ['Weekly limit', '5 hour limit']], ['Flash', ['Weekly limit']], [null, ['Session']]]);
    });
});
