// @vitest-environment happy-dom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { ContextUsageCard } from './ContextUsageCard.tsx';

describe('ContextUsageCard', () => {
    afterEach(cleanup);

    it('renders tokens used, configured compaction window and percentage bar from real provider data', () => {
        render(<ContextUsageCard contextUsage={{ usedTokens: 200_000, windowTokens: 400_000 }} />);

        expect(screen.getByText('Main chat'))
            .toBeTruthy();
        expect(screen.getByText('50% used'))
            .toBeTruthy();
        expect(screen.getByText('200k / 400k tokens'))
            .toBeTruthy();

        const bar = screen.getByRole('progressbar', { name: 'Main chat context' });

        expect(bar.getAttribute('value'))
            .toBe('50');
        expect(bar.getAttribute('max'))
            .toBe('100');
    });

    it('says not available when the provider gives no context numbers', () => {
        render(<ContextUsageCard contextUsage={undefined} />);

        expect(screen.getByText('Main chat'))
            .toBeTruthy();
        expect(screen.getByText('Not available'))
            .toBeTruthy();
        expect(screen.queryByRole('progressbar'))
            .toBeNull();
    });
});
