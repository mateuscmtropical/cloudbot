// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BackgroundWorkBar } from './BackgroundWorkBar.tsx';

afterEach(cleanup);

describe('BackgroundWorkBar', () => {
    it('shows nothing without background work', () => {
        const { container } = render(<BackgroundWorkBar tasks={[]} onStop={vi.fn()} />);

        expect(container.innerHTML)
            .toBe('');
    });

    it('starts closed, counts the tasks, toggles from the whole card, and keeps stop independent', () => {
        const onStop = vi.fn();

        render(<BackgroundWorkBar tasks={['Build the app', 'Read the logs']} onStop={onStop} />);
        expect(screen.getByRole('status').textContent)
            .toContain('2 tasks in the background');
        expect(screen.queryAllByRole('listitem'))
            .toEqual([]);
        expect(screen.getByText('Build the app, Read the logs'))
            .toBeDefined();
        expect(screen.getByRole('button', { name: 'Show what runs' })
            .getAttribute('aria-expanded'))
            .toBe('false');

        // Clicking Stop must stop without opening the card.
        fireEvent.click(screen.getByRole('button', { name: 'Stop the background work' }));
        expect(onStop)
            .toHaveBeenCalledTimes(1);
        expect(screen.queryAllByRole('listitem'))
            .toEqual([]);

        // Clicking the status text or card body toggles the card open and closed.
        fireEvent.click(screen.getByRole('status'));
        expect(screen.getAllByRole('listitem')
            .map(line => line.textContent))
            .toEqual(['Build the app', 'Read the logs']);

        fireEvent.click(screen.getByRole('status'));
        expect(screen.queryAllByRole('listitem'))
            .toEqual([]);
        expect(screen.getByText('Build the app, Read the logs'))
            .toBeDefined();
    });

    it('counts the subagents, lists what each one does with its time after opening, and folds the list', () => {
        vi.useFakeTimers({ now: 100_000 });

        const subagents = [
            { id: 'a1', description: 'Read the logs', startedAt: 35_000, isInBackground: true },
            { id: 'a2', description: 'Find the files', startedAt: 98_000, isInBackground: false },
        ];

        render(<BackgroundWorkBar tasks={['Build the app']} subagents={subagents} onStop={vi.fn()} />);

        const lines = (): (string | null)[] => screen.queryAllByRole('listitem')
            .map(line => line.textContent);

        expect(screen.getByRole('status').textContent)
            .toBe('2 subagents, 1 task');
        expect(lines())
            .toEqual([]);

        fireEvent.click(screen.getByRole('button', { name: 'Show what runs' }));
        expect(lines())
            .toEqual(['Read the logs1m 05s', 'Find the files2s', 'Build the app']);
        act(() => {
            vi.advanceTimersByTime(3000);
        });
        expect(lines())
            .toEqual(['Read the logs1m 08s', 'Find the files5s', 'Build the app']);

        fireEvent.click(screen.getByRole('button', { name: 'Hide what runs' }));
        expect(lines())
            .toEqual([]);
        expect(screen.getByText('Read the logs, Find the files, Build the app'))
            .toBeDefined();
        fireEvent.click(screen.getByRole('button', { name: 'Show what runs' }));
        expect(lines())
            .toHaveLength(3);
        vi.useRealTimers();
    });

    it('stays closed when new subagents arrive, on reconnect updates, and resets to closed after all work finishes', () => {
        const first = { id: 'a1', description: 'Read the logs', startedAt: 10_000, isInBackground: true };
        const second = { id: 'a2', description: 'Run tests', startedAt: 20_000, isInBackground: true };
        const { rerender } = render(<BackgroundWorkBar tasks={[]} subagents={[first]} onStop={vi.fn()} />);

        expect(screen.queryAllByRole('listitem'))
            .toEqual([]);

        // A new subagent arriving keeps the bar closed.
        rerender(<BackgroundWorkBar tasks={[]} subagents={[first, second]} onStop={vi.fn()} />);
        expect(screen.queryAllByRole('listitem'))
            .toEqual([]);

        // Opening the card, clearing all work, and receiving new work later starts closed again.
        fireEvent.click(screen.getByRole('button', { name: 'Show what runs' }));
        expect(screen.getAllByRole('listitem'))
            .toHaveLength(2);

        rerender(<BackgroundWorkBar tasks={[]} subagents={[]} onStop={vi.fn()} />);
        rerender(<BackgroundWorkBar tasks={[]} subagents={[second]} onStop={vi.fn()} />);
        expect(screen.queryAllByRole('listitem'))
            .toEqual([]);
        expect(screen.getByRole('button', { name: 'Show what runs' })
            .getAttribute('aria-expanded'))
            .toBe('false');
    });

    it('offers no Stop of its own for a subagent the reply waits for', () => {
        render(<BackgroundWorkBar tasks={[]} subagents={[{ id: 'a1', description: 'Read the logs', startedAt: 0, isInBackground: false }]} onStop={vi.fn()} />);

        expect(screen.getByText('1 subagent running'))
            .toBeDefined();
        expect(screen.queryByRole('button', { name: 'Stop the background work' }))
            .toBeNull();
    });

    it('shows known model, effort, context tokens and time per item, and stops only that item without toggling the card', () => {
        vi.useFakeTimers({ now: 100_000 });
        const onStop = vi.fn();
        const onStopTask = vi.fn();
        const subagents = [
            { id: 'a1', description: 'Inspect logs', startedAt: 40_000, isInBackground: true, model: 'claude-sonnet-5-6', effort: 'high', contextTokens: 12_500 },
            { id: 'a2', description: 'Quick check', startedAt: 95_000, isInBackground: true },
        ];
        const taskItems = [
            { id: 'b1', description: 'Build app', startedAt: 70_000 },
        ];

        render(<BackgroundWorkBar tasks={['Build app']} taskItems={taskItems} subagents={subagents} onStop={onStop} onStopTask={onStopTask} />);
        fireEvent.click(screen.getByRole('button', { name: 'Show what runs' }));

        expect(screen.getByText('Sonnet · high · 12.5k tokens'))
            .toBeTruthy();
        expect(screen.getByText('1m 00s'))
            .toBeTruthy();
        expect(screen.getByText('30s'))
            .toBeTruthy();

        // Clicking an item's Stop button calls onStopTask with only that item and does not toggle the card.
        fireEvent.click(screen.getByRole('button', { name: 'Stop Inspect logs' }));
        expect(onStopTask)
            .toHaveBeenCalledWith({ id: 'a1', description: 'Inspect logs', kind: 'subagent' });
        expect(onStop)
            .not.toHaveBeenCalled();
        expect(screen.getAllByRole('listitem'))
            .toHaveLength(3);

        fireEvent.click(screen.getByRole('button', { name: 'Stop Build app' }));
        expect(onStopTask)
            .toHaveBeenCalledWith({ id: 'b1', description: 'Build app', kind: 'task' });
        vi.useRealTimers();
    });

    it('shows short model names without effort, elapsed time, and Stop button for resumed subagents', () => {
        vi.useFakeTimers({ now: 200_000 });
        const onStopTask = vi.fn();
        const subagents = [
            { id: 'a_resumed', description: 'Resumed analysis', startedAt: 80_000, isInBackground: true, model: 'claude-opus-5-6', contextTokens: 274_000 },
        ];

        render(<BackgroundWorkBar tasks={[]} subagents={subagents} onStop={vi.fn()} onStopTask={onStopTask} />);
        fireEvent.click(screen.getByRole('button', { name: 'Show what runs' }));

        expect(screen.getByText('Opus · 274k tokens'))
            .toBeTruthy();
        expect(screen.getByText('2m 00s'))
            .toBeTruthy();

        fireEvent.click(screen.getByRole('button', { name: 'Stop Resumed analysis' }));
        expect(onStopTask)
            .toHaveBeenCalledWith({ id: 'a_resumed', description: 'Resumed analysis', kind: 'subagent' });
        vi.useRealTimers();
    });
});
