// @vitest-environment happy-dom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { ContextUsageCard } from './ContextUsageCard.tsx';

describe('ContextUsageCard', () => {
    afterEach(cleanup);

    it('renders tokens used, window size and percentage bar from real provider data', () => {
        render(<ContextUsageCard contextUsage={{ usedTokens: 45_000, windowTokens: 200_000 }} />);

        expect(screen.getByText('Main chat'))
            .toBeTruthy();
        expect(screen.getByText('23% used'))
            .toBeTruthy();
        expect(screen.getByText('45k / 200k tokens'))
            .toBeTruthy();

        const bar = screen.getByRole('progressbar', { name: 'Main chat context' });

        expect(bar.getAttribute('value'))
            .toBe('23');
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
