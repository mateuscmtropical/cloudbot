// @vitest-environment happy-dom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProviderUsageStreamPlanEvent, ProviderUsageSummary } from '../../shared/providerTypes.ts';
import { getProviderUsage, streamProviderUsage } from '../apiClient.ts';
import { ProviderUsagePanel } from './ProviderUsagePanel.tsx';

vi.mock('../apiClient.ts', () => ({
    getProviderUsage: vi.fn(),
    streamProviderUsage: vi.fn(),
}));

function mockImmediateUsageStream(summaries: ProviderUsageSummary[]): void {
    vi.mocked(streamProviderUsage)
        .mockImplementation((handlers) => {
            queueMicrotask(() => {
                handlers.onPlan({
                    providers: summaries.map(summary => ({ provider: summary.provider, label: summary.label })),
                });
                summaries.forEach((summary) => {
                    handlers.onUsage(summary);
                });
                handlers.onDone();
            });

            return () => undefined;
        });
}

describe('ProviderUsagePanel', () => {
    beforeEach(() => {
        vi.mocked(getProviderUsage)
            .mockResolvedValue([]);
    });

    afterEach(() => {
        cleanup();
        vi.resetAllMocks();
    });

    it('shows the limits of a provider and says when another one has no usage', async () => {
        mockImmediateUsageStream([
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
        mockImmediateUsageStream([{ provider: 'claude', label: 'Claude', hasSource: true, windows: [] }]);

        render(<ProviderUsagePanel isOpen={true} />);

        expect(await screen.findByText('Could not be read now'))
            .toBeTruthy();
    });

    it('puts the provider of the bot first', async () => {
        const windows = [{ label: 'Weekly limit', usedPercent: 40, resetsAt: null, resetsText: null }];

        mockImmediateUsageStream([{ provider: 'claude', label: 'Claude', hasSource: true, windows }, { provider: 'chatgpt', label: 'ChatGPT', hasSource: true, windows }]);

        render(<ProviderUsagePanel isOpen={true} currentProvider="chatgpt" />);
        await screen.findByText('Claude');

        const names = screen.getAllByRole('heading', { level: 4 })
            .map(heading => heading.textContent);

        expect(names)
            .toEqual(['ChatGPT', 'Claude']);
    });

    it('names a set of models once above its limits and keeps the full name for a screen reader', async () => {
        const limit = { usedPercent: 12.5, resetsAt: null, resetsText: null };

        mockImmediateUsageStream([{ provider: 'gemini', label: 'Gemini', hasSource: true, windows: [{ ...limit, label: 'Gemini 3 models: 5 hour limit' }, { ...limit, label: 'Gemini 3 models: Weekly limit' }] }]);

        render(<ProviderUsagePanel isOpen={true} />);

        expect(await screen.findAllByText('Gemini 3 models'))
            .toHaveLength(1);
        expect(screen.getByText('Weekly limit'))
            .toBeTruthy();
        expect(screen.getByRole('progressbar', { name: 'Gemini Gemini 3 models: Weekly limit' }))
            .toBeTruthy();
    });

    it('streams each provider card as soon as it arrives while showing Reading for the rest', () => {
        let captureHandlers: {
            onPlan: (plan: ProviderUsageStreamPlanEvent) => void;
            onUsage: (summary: ProviderUsageSummary) => void;
            onDone: () => void;
            onError: () => void;
        } | undefined;

        vi.mocked(streamProviderUsage)
            .mockImplementation((handlers) => {
                captureHandlers = handlers;

                return () => undefined;
            });

        render(<ProviderUsagePanel isOpen={true} currentProvider="claude" />);

        act(() => {
            captureHandlers?.onPlan({
                providers: [
                    { provider: 'claude', label: 'Claude' },
                    { provider: 'chatgpt', label: 'ChatGPT' },
                ],
            });
        });

        expect(screen.getAllByText('Reading...'))
            .toHaveLength(2);

        act(() => {
            captureHandlers?.onUsage({
                provider: 'claude',
                label: 'Claude',
                hasSource: true,
                windows: [{ label: 'Session', usedPercent: 31, resetsAt: null, resetsText: null }],
            });
        });

        // Claude renders immediately while ChatGPT is still reading.
        expect(screen.getByText('31% used'))
            .toBeTruthy();
        expect(screen.getAllByText('Reading...'))
            .toHaveLength(1);

        act(() => {
            captureHandlers?.onUsage({
                provider: 'chatgpt',
                label: 'ChatGPT',
                hasSource: true,
                windows: [{ label: 'Weekly limit', usedPercent: 18, resetsAt: null, resetsText: null }],
            });
            captureHandlers?.onDone();
        });

        expect(screen.getByText('18% used'))
            .toBeTruthy();
        expect(screen.queryByText('Reading...'))
            .toBeNull();
    });

    it('does not ask while the menu is closed and shows a failure', async () => {
        vi.mocked(streamProviderUsage)
            .mockImplementation((handlers) => {
                queueMicrotask(() => {
                    handlers.onError();
                });

                return () => undefined;
            });

        const { rerender } = render(<ProviderUsagePanel isOpen={false} />);

        expect(streamProviderUsage)
            .not.toHaveBeenCalled();

        rerender(<ProviderUsagePanel isOpen={true} />);

        expect(await screen.findByText('The plan usage could not be loaded.'))
            .toBeTruthy();
    });
});
