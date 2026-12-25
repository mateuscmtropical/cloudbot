// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConfirmDialog } from './ConfirmDialog.tsx';

describe('ConfirmDialog', () => {
    afterEach(cleanup);

    it('uses an alertdialog, focuses Cancel, and confirms deletion', () => {
        const onConfirm = vi.fn();
        const onCancel = vi.fn();

        render(<ConfirmDialog title="Delete Ana?" message="The bot data will be removed for good." onConfirm={onConfirm} onCancel={onCancel} />);

        const dialog = screen.getByRole('alertdialog', { name: 'Delete Ana?' });
        const cancelButton = screen.getByRole('button', { name: 'Cancel' });
        const message = screen.getByText('The bot data will be removed for good.');

        expect(dialog.getAttribute('aria-describedby'))
            .toBe(message.id);
        expect(document.activeElement)
            .toBe(cancelButton);

        fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
        expect(onConfirm)
            .toHaveBeenCalledTimes(1);
        expect(onCancel)
            .not.toHaveBeenCalled();
    });

    it('cancels on Escape and displays a server refusal in the dialog', () => {
        const onCancel = vi.fn();

        render(<ConfirmDialog title="Delete Ana?" message="The bot data will be removed for good." error="The last bot cannot be deleted." onConfirm={vi.fn()} onCancel={onCancel} />);

        const alertText = screen.getByRole('alert').textContent;

        expect(alertText)
            .toContain('The last bot cannot be deleted.');

        // A browser turns Escape on an open dialog into this event.
        fireEvent(screen.getByRole('alertdialog'), new Event('cancel', { cancelable: true }));
        expect(onCancel)
            .toHaveBeenCalledTimes(1);
    });

    it('cancels from a click on the backdrop but not from a click inside', () => {
        const onCancel = vi.fn();

        render(<ConfirmDialog title="Delete Ana?" message="The bot data will be removed for good." onConfirm={vi.fn()} onCancel={onCancel} />);

        fireEvent.click(screen.getByText('The bot data will be removed for good.'));
        expect(onCancel)
            .not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('alertdialog'));
        expect(onCancel)
            .toHaveBeenCalledTimes(1);
    });

    it('cancels when dragged down on its sheet grab handle', () => {
        const onCancel = vi.fn();
        const view = render(<ConfirmDialog title="Delete Ana?" message="The bot data will be removed for good." onConfirm={vi.fn()} onCancel={onCancel} />);
        const handle = view.container.querySelector('[data-sheet-handle="true"]');

        if (handle === null) {
            throw new Error('The sheet handle is missing');
        }

        const startTouch = { identifier: 1, target: handle, clientX: 100, clientY: 100 } as unknown as Touch;
        const endTouch = { identifier: 1, target: handle, clientX: 100, clientY: 240 } as unknown as Touch;

        fireEvent.touchStart(handle, { touches: [startTouch], targetTouches: [startTouch], changedTouches: [startTouch] });
        fireEvent.touchMove(handle, { touches: [endTouch], targetTouches: [endTouch], changedTouches: [endTouch] });
        fireEvent.touchEnd(handle, { touches: [], targetTouches: [], changedTouches: [endTouch] });

        expect(onCancel)
            .toHaveBeenCalledTimes(1);
    });

    it('uses custom busyLabel and ignores Escape cancellation while busy', () => {
        const onCancel = vi.fn();

        render(
            <ConfirmDialog
                title="Restore backup?"
                message="Memory restarts."
                confirmLabel="Restore"
                busyLabel="Restoring..."
                isBusy={true}
                onConfirm={vi.fn()}
                onCancel={onCancel}
            />,
        );

        expect(screen.getByRole('button', { name: 'Restoring...' }))
            .toBeTruthy();

        fireEvent(screen.getByRole('alertdialog'), new Event('cancel', { cancelable: true }));
        expect(onCancel)
            .not.toHaveBeenCalled();
    });
});
