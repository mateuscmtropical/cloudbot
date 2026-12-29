// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProviderUsageSummary } from '../../shared/providerTypes.ts';
import { getBotUsage } from '../apiClient.ts';
import { UsageStrip } from './UsageStrip.tsx';

vi.mock('../apiClient.ts', () => ({
    getBotUsage: vi.fn(),
}));

const MINUTE_MS = 61_000;

let visibilityState = 'visible';

function claudeAt(usedPercent: number): ProviderUsageSummary {
    return { provider: 'claude', label: 'Claude', hasSource: true, windows: [{ label: 'Week (all models)', usedPercent, resetsAt: null, resetsText: null }] };
}

function strip({ isRunning = false, changeCount = 0, onOpen = vi.fn() }: { isRunning?: boolean; changeCount?: number; onOpen?: () => void }): ReactElement {
    return <UsageStrip botId="bot-1" isRunning={isRunning} changeCount={changeCount} onOpen={onOpen} />;
}

// Lets the answered request reach the page, with the clock moved by the given time.
async function pass(milliseconds = 0): Promise<void> {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(milliseconds);
    });
}

function shownText(): string | null {
    return screen.getByRole('button').textContent;
}

async function showPage(state: string): Promise<void> {
    visibilityState = state;
    document.dispatchEvent(new Event('visibilitychange'));
    await pass();
}

describe('UsageStrip', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        visibilityState = 'visible';
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibilityState });
        vi.mocked(getBotUsage)
            .mockResolvedValue(claudeAt(78));
    });

    afterEach(() => {
        cleanup();
        vi.resetAllMocks();
        vi.useRealTimers();
    });

    it('asks the owner to reconnect instead of showing old plan usage', async () => {
        vi.mocked(getBotUsage)
            .mockResolvedValue({ provider: 'claude', label: 'Claude', isDisconnected: true, hasSource: false, windows: [] });
        render(strip({}));
        await pass();
        expect(shownText())
            .toBe('Claude disconnected. Reconnect or switch provider.');
    });

    it('names the provider with its limits, colors a high one and opens the details', async () => {
        const onOpen = vi.fn();
        const { container } = render(strip({ onOpen }));

        expect(shownText())
            .toBe('Reading the plan usage...');
        await pass();

        expect(shownText())
            .toBe('ClaudeWeek 78%');
        expect(container.querySelector('.usage-strip-limit')
            ?.getAttribute('data-level'))
            .toBe('high');

        fireEvent.click(screen.getByRole('button'));
        expect(onOpen)
            .toHaveBeenCalledTimes(1);
    });

    it('says when the provider has no usage source and when it could not be read', async () => {
        vi.mocked(getBotUsage)
            .mockResolvedValueOnce({ provider: 'grok', label: 'Grok', hasSource: false, windows: [] })
            .mockResolvedValueOnce({ provider: 'claude', label: 'Claude', hasSource: true, windows: [] })
            .mockRejectedValueOnce(new Error('down'));
        const { rerender } = render(strip({}));

        await pass();
        expect(shownText())
            .toBe('Grok does not report its plan usage');

        rerender(strip({ changeCount: 1 }));
        await pass();
        expect(shownText())
            .toBe('Claude: the plan usage could not be read now');

        rerender(strip({ changeCount: 2 }));
        await pass();
        expect(shownText())
            .toBe('The plan usage could not be read');
    });

    it('never shows the numbers of the old provider after a change', async () => {
        const { rerender } = render(strip({}));

        await pass();
        vi.mocked(getBotUsage)
            .mockResolvedValue({ provider: 'chatgpt', label: 'ChatGPT', hasSource: true, windows: [{ label: '5 hour limit', usedPercent: 8, resetsAt: null, resetsText: null }] });
        rerender(strip({ changeCount: 1 }));

        expect(shownText())
            .toBe('Reading the plan usage...');
        await pass();
        expect(shownText())
            .toBe('ChatGPT5h 8%');
    });

    it('reads again each minute during a turn, when it ends and a minute later, and then rarely', async () => {
        const { rerender } = render(strip({ isRunning: true }));

        await pass();
        await pass(2 * MINUTE_MS);
        expect(getBotUsage)
            .toHaveBeenCalledTimes(3);

        vi.mocked(getBotUsage)
            .mockResolvedValue(claudeAt(80));
        rerender(strip({ isRunning: false }));
        await pass();
        expect(shownText())
            .toBe('ClaudeWeek 80%');
        expect(getBotUsage)
            .toHaveBeenCalledTimes(4);

        await pass(MINUTE_MS);
        expect(getBotUsage)
            .toHaveBeenCalledTimes(5);
        await pass(MINUTE_MS);
        expect(getBotUsage)
            .toHaveBeenCalledTimes(5);
    });

    it('keeps the last numbers when a later read fails', async () => {
        render(strip({ isRunning: true }));
        await pass();
        vi.mocked(getBotUsage)
            .mockRejectedValue(new Error('down'));
        await pass(MINUTE_MS);

        expect(shownText())
            .toBe('ClaudeWeek 78%');
    });

    it('keeps the last numbers across a single transient empty read and retries quickly before showing an error', async () => {
        render(strip({ isRunning: true }));
        await pass();
        expect(shownText())
            .toBe('ClaudeWeek 78%');

        vi.mocked(getBotUsage)
            .mockResolvedValueOnce({ provider: 'claude', label: 'Claude', hasSource: true, windows: [] })
            .mockResolvedValueOnce(claudeAt(81));

        await pass(MINUTE_MS);
        // Keeps the last known limits instead of flashing an error on one transient miss.
        expect(shownText())
            .toBe('ClaudeWeek 78%');

        // Retries after 15 seconds and recovers cleanly.
        await pass(15_000);
        expect(shownText())
            .toBe('ClaudeWeek 81%');

        // Two consecutive empty reads do surface the error honestly.
        vi.mocked(getBotUsage)
            .mockResolvedValue({ provider: 'claude', label: 'Claude', hasSource: true, windows: [] });
        await pass(MINUTE_MS);
        expect(shownText())
            .toBe('ClaudeWeek 81%');
        await pass(15_000);
        expect(shownText())
            .toBe('Claude: the plan usage could not be read now');
    });

    it('asks for nothing while the page is hidden and reads at once when it is back', async () => {
        render(strip({ isRunning: true }));
        await pass();
        await showPage('hidden');
        await pass(10 * MINUTE_MS);
        expect(getBotUsage)
            .toHaveBeenCalledTimes(1);

        await showPage('visible');
        expect(getBotUsage)
            .toHaveBeenCalledTimes(2);
    });

    it('shows short model and effort after the provider name, including providers without effort or usage data', async () => {
        vi.mocked(getBotUsage)
            .mockResolvedValueOnce({
                provider: 'claude',
                label: 'Claude',
                activeModel: 'Sonnet',
                activeEffort: 'medium',
                hasSource: true,
                windows: [{ label: 'Session', usedPercent: 70, resetsAt: null, resetsText: null }],
            })
            .mockResolvedValueOnce({
                provider: 'grok',
                label: 'Grok',
                activeModel: '4',
                activeEffort: null,
                hasSource: false,
                windows: [],
            })
            .mockResolvedValueOnce({
                provider: 'claude',
                label: 'Claude',
                activeModel: 'Opus',
                activeEffort: 'low',
                hasSource: true,
                windows: [{ label: 'Session', usedPercent: 70, resetsAt: null, resetsText: null }],
            });

        const { rerender } = render(<UsageStrip botId="bot-1" isRunning={false} changeCount={0} refreshCount={0} onOpen={vi.fn()} />);

        await pass();
        expect(shownText())
            .toBe('Claude Sonnet mediumSession 70%');

        rerender(<UsageStrip botId="bot-1" isRunning={false} changeCount={1} refreshCount={0} onOpen={vi.fn()} />);
        await pass();
        expect(shownText())
            .toBe('Grok 4 does not report its plan usage');

        // Refreshing model/effort updates in place without flashing loading.
        rerender(<UsageStrip botId="bot-1" isRunning={false} changeCount={1} refreshCount={1} onOpen={vi.fn()} />);
        expect(shownText())
            .toBe('Grok 4 does not report its plan usage');
        await pass();
        expect(shownText())
            .toBe('Claude Opus lowSession 70%');
    });

    it('shows Context next to plan usage with the same bar and warning level, and omits it when unknown', async () => {
        vi.mocked(getBotUsage)
            .mockResolvedValue({
                provider: 'claude',
                label: 'Claude',
                activeModel: 'Sonnet',
                activeEffort: 'medium',
                hasSource: true,
                windows: [
                    { label: 'Session', usedPercent: 70, resetsAt: null, resetsText: null },
                    { label: 'Week (all models)', usedPercent: 42, resetsAt: null, resetsText: null },
                ],
            });

        const { container, rerender } = render(
            <UsageStrip
                botId="bot-1"
                isRunning={false}
                changeCount={0}
                contextUsage={{ usedTokens: 200_000, windowTokens: 400_000 }}
                onOpen={vi.fn()}
            />,
        );

        // During initial loading, only the loading message shows.
        expect(shownText())
            .toBe('Reading the plan usage...');
        await pass();

        expect(shownText())
            .toBe('Claude Sonnet mediumSession 70%Week 42%Context 50%');
        const limits = container.querySelectorAll('.usage-strip-limit');

        expect(limits)
            .toHaveLength(3);
        expect(limits[2]?.getAttribute('data-level'))
            .toBe('normal');

        // Switching to a chat/thread with high context against the 400k compaction limit updates the level and percent.
        rerender(
            <UsageStrip
                botId="bot-1"
                isRunning={false}
                changeCount={0}
                contextUsage={{ usedTokens: 368_000, windowTokens: 400_000 }}
                onOpen={vi.fn()}
            />,
        );
        expect(shownText())
            .toBe('Claude Sonnet mediumSession 70%Week 42%Context 92%');
        expect(container.querySelectorAll('.usage-strip-limit')[2]?.getAttribute('data-level'))
            .toBe('critical');

        // When context is unknown, omit it from the strip.
        rerender(<UsageStrip botId="bot-1" isRunning={false} changeCount={0} contextUsage={undefined} onOpen={vi.fn()} />);
        expect(shownText())
            .toBe('Claude Sonnet mediumSession 70%Week 42%');
        expect(container.querySelectorAll('.usage-strip-limit'))
            .toHaveLength(2);
    });

    it('still shows Context when the provider does not report plan usage', async () => {
        vi.mocked(getBotUsage)
            .mockResolvedValue({
                provider: 'grok',
                label: 'Grok',
                activeModel: '4',
                activeEffort: null,
                hasSource: false,
                windows: [],
            });

        render(
            <UsageStrip
                botId="bot-1"
                isRunning={false}
                changeCount={0}
                contextUsage={{ usedTokens: 80_000, windowTokens: 200_000 }}
                onOpen={vi.fn()}
            />,
        );

        await pass();
        expect(shownText())
            .toBe('Grok 4 does not report its plan usageContext 40%');
    });

    it('renders the model, Session, Week, Fable and Context indicators in one strip row', async () => {
        vi.mocked(getBotUsage)
            .mockResolvedValue({
                provider: 'claude',
                label: 'Claude',
                activeModel: 'Sonnet',
                activeEffort: 'medium',
                hasSource: true,
                windows: [
                    { label: 'Session', usedPercent: 13, resetsAt: null, resetsText: null },
                    { label: 'Week (all models)', usedPercent: 25, resetsAt: null, resetsText: null },
                    { label: 'Week (Fable)', usedPercent: 0, resetsAt: null, resetsText: null },
                ],
            });

        const { container } = render(
            <UsageStrip
                botId="bot-1"
                isRunning={false}
                changeCount={0}
                contextUsage={{ usedTokens: 276_000, windowTokens: 400_000 }}
                onOpen={vi.fn()}
            />,
        );

        await pass();

        expect(container.querySelector('.usage-strip-provider')?.textContent)
            .toBe('Claude Sonnet medium');

        const limitTexts = Array.from(container.querySelectorAll('.usage-strip-limit'))
            .map(limit => limit.textContent);

        expect(limitTexts)
            .toEqual(['Session 13%', 'Week 25%', 'Fable 0%', 'Context 69%']);
    });
});
