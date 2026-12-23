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

    it('counts the tasks, names them and stops them', () => {
        const onStop = vi.fn();

        render(<BackgroundWorkBar tasks={['Build the app', 'Read the logs']} onStop={onStop} />);
        expect(screen.getByRole('status').textContent)
            .toContain('2 tasks in the background');
        expect(screen.getByText('Build the app, Read the logs'))
            .toBeDefined();
        fireEvent.click(screen.getByRole('button', { name: 'Stop the background work' }));
        expect(onStop)
            .toHaveBeenCalledTimes(1);
    });

    it('counts the subagents, lists what each one does with its time, and folds the list', () => {
        vi.useFakeTimers({ now: 100_000 });

        const subagents = [
            { id: 'a1', description: 'Read the logs', startedAt: 35_000, isInBackground: true },
            { id: 'a2', description: 'Find the files', startedAt: 98_000, isInBackground: false },
        ];

        render(<BackgroundWorkBar tasks={['Build the app']} subagents={subagents} onStop={vi.fn()} />);

        const lines = (): (string | null)[] => screen.queryAllByRole('listitem')
            .map(line => line.textContent);

        expect(screen.getByRole('status').textContent)
            .toBe('2 subagents running, 1 task in the background');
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

    it('offers no Stop of its own for a subagent the reply waits for', () => {
        render(<BackgroundWorkBar tasks={[]} subagents={[{ id: 'a1', description: 'Read the logs', startedAt: 0, isInBackground: false }]} onStop={vi.fn()} />);

        expect(screen.getByText('1 subagent running'))
            .toBeDefined();
        expect(screen.queryByRole('button', { name: 'Stop the background work' }))
            .toBeNull();
    });
});
