// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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
});
