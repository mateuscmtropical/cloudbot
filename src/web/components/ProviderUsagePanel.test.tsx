// @vitest-environment happy-dom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { getProviderUsage } from '../apiClient.ts';
import { ProviderUsagePanel } from './ProviderUsagePanel.tsx';

vi.mock('../apiClient.ts', () => ({
    getProviderUsage: vi.fn(),
}));

describe('ProviderUsagePanel', () => {
    afterEach(() => {
        cleanup();
        vi.resetAllMocks();
    });

    it('shows the limits of a provider and says when another one has no usage', async () => {
        vi.mocked(getProviderUsage)
            .mockResolvedValue([
                { provider: 'claude', label: 'Claude', hasSource: true, windows: [{ label: 'Session', usedPercent: 25, resetsAt: null, resetsText: 'Nov 7, 11pm (America/Sao_Paulo)' }] },
                { provider: 'gemini', label: 'Gemini', hasSource: false, windows: [] },
            ]);

        render(<ProviderUsagePanel isOpen={true} />);

        expect(await screen.findByText('Resets Nov 7, 11pm (America/Sao_Paulo)'))
            .toBeTruthy();
        expect(screen.getByText('25% used'))
            .toBeTruthy();
        expect(screen.getByText('Not available for this provider'))
            .toBeTruthy();
        const bar = screen.getByRole('progressbar', { name: 'Claude Session' });

        expect(bar.getAttribute('value'))
            .toBe('25');
    });

    it('tells a provider that could not be read now from one with no usage', async () => {
        vi.mocked(getProviderUsage)
            .mockResolvedValue([{ provider: 'claude', label: 'Claude', hasSource: true, windows: [] }]);

        render(<ProviderUsagePanel isOpen={true} />);

        expect(await screen.findByText('Could not be read now'))
            .toBeTruthy();
    });

    it('puts the provider of the bot first', async () => {
        const windows = [{ label: 'Weekly limit', usedPercent: 40, resetsAt: null, resetsText: null }];

        vi.mocked(getProviderUsage)
            .mockResolvedValue([{ provider: 'claude', label: 'Claude', hasSource: true, windows }, { provider: 'chatgpt', label: 'ChatGPT', hasSource: true, windows }]);

        render(<ProviderUsagePanel isOpen={true} currentProvider="chatgpt" />);
        await screen.findByText('Claude');

        const names = screen.getAllByRole('heading', { level: 4 })
            .map(heading => heading.textContent);

        expect(names)
            .toEqual(['ChatGPT', 'Claude']);
    });

    it('names a set of models once above its limits and keeps the full name for a screen reader', async () => {
        const limit = { usedPercent: 12.5, resetsAt: null, resetsText: null };

        vi.mocked(getProviderUsage)
            .mockResolvedValue([{ provider: 'gemini', label: 'Gemini', hasSource: true, windows: [{ ...limit, label: 'Gemini 3 models: 5 hour limit' }, { ...limit, label: 'Gemini 3 models: Weekly limit' }] }]);

        render(<ProviderUsagePanel isOpen={true} />);

        expect(await screen.findAllByText('Gemini 3 models'))
            .toHaveLength(1);
        expect(screen.getByText('Weekly limit'))
            .toBeTruthy();
        expect(screen.getByRole('progressbar', { name: 'Gemini Gemini 3 models: Weekly limit' }))
            .toBeTruthy();
    });

    it('does not ask while the menu is closed and shows a failure', async () => {
        vi.mocked(getProviderUsage)
            .mockRejectedValue(new Error('down'));

        const { rerender } = render(<ProviderUsagePanel isOpen={false} />);

        expect(getProviderUsage)
            .not.toHaveBeenCalled();

        rerender(<ProviderUsagePanel isOpen={true} />);

        expect(await screen.findByText('The plan usage could not be loaded.'))
            .toBeTruthy();
    });
});
