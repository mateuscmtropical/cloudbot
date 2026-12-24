// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BottomSheetChrome } from './components/BottomSheetChrome.tsx';
import { shouldCloseAfterDrag } from './useBottomSheetDrag.ts';

function SheetHarness({ isOpen, onClose, onRowClick }: { isOpen: boolean; onClose: () => void; onRowClick?: () => void }): ReactElement {
    const sheetRef = useRef<HTMLDivElement>(null);

    return (
        <div ref={sheetRef} data-testid="sheet" className="sheet-surface">
            <BottomSheetChrome isOpen={isOpen} onClose={onClose} sheetRef={sheetRef}>
                <button type="button" onClick={onRowClick ?? vi.fn()}>Row action</button>
                <div data-testid="nested-scroller" style={{ overflowY: 'auto', height: '100px' }}>
                    <p>Nested item</p>
                </div>
                <p>Sheet content</p>
            </BottomSheetChrome>
        </div>
    );
}

function makeTouch(target: EventTarget, clientY: number, identifier = 1): Touch {
    return {
        identifier,
        target,
        clientX: 100,
        clientY,
        pageX: 100,
        pageY: clientY,
        screenX: 100,
        screenY: clientY,
        radiusX: 1,
        radiusY: 1,
        rotationAngle: 0,
        force: 1,
    };
}

function touchDrag(target: Element, startY: number, endY: number): { moveDefaultPrevented: boolean } {
    const startTouch = makeTouch(target, startY);
    const moveTouch = makeTouch(target, endY);

    fireEvent.touchStart(target, { touches: [startTouch], targetTouches: [startTouch], changedTouches: [startTouch] });

    const moveEvent = new TouchEvent('touchmove', {
        bubbles: true,
        cancelable: true,
        touches: [moveTouch],
        targetTouches: [moveTouch],
        changedTouches: [moveTouch],
    });

    target.dispatchEvent(moveEvent);
    fireEvent.touchEnd(target, { touches: [], targetTouches: [], changedTouches: [moveTouch] });

    return { moveDefaultPrevented: moveEvent.defaultPrevented };
}

describe('shouldCloseAfterDrag', () => {
    it('closes past the distance threshold or on a fast downward flick, and springs back on a short drag', () => {
        expect(shouldCloseAfterDrag(120, 400, 400))
            .toBe(true);
        expect(shouldCloseAfterDrag(45, 400, 50))
            .toBe(true);
        expect(shouldCloseAfterDrag(25, 400, 300))
            .toBe(false);
    });
});

describe('BottomSheetChrome and useBottomSheetDrag', () => {
    afterEach(() => {
        cleanup();
        vi.useRealTimers();
    });

    it('closes on touch drag down from the grab handle and calls preventDefault on touchmove', () => {
        const onClose = vi.fn();
        const view = render(<SheetHarness isOpen onClose={onClose} />);
        const handle = view.container.querySelector('[data-sheet-handle="true"]');

        if (handle === null) {
            throw new Error('The sheet handle is missing');
        }

        const { moveDefaultPrevented } = touchDrag(handle, 100, 240);

        expect(moveDefaultPrevented)
            .toBe(true);
        expect(onClose)
            .toHaveBeenCalledTimes(1);
    });

    it('springs back and stays open on a short touch drag down', () => {
        const onClose = vi.fn();
        const view = render(<SheetHarness isOpen onClose={onClose} />);
        const sheet = screen.getByTestId('sheet');
        const handle = view.container.querySelector('[data-sheet-handle="true"]');

        if (handle === null) {
            throw new Error('The sheet handle is missing');
        }

        const startTouch = makeTouch(handle, 100);
        const moveTouch = makeTouch(handle, 120);

        fireEvent.touchStart(handle, { touches: [startTouch], targetTouches: [startTouch], changedTouches: [startTouch] });
        fireEvent.touchMove(handle, { touches: [moveTouch], targetTouches: [moveTouch], changedTouches: [moveTouch] });

        expect(sheet.style.transform)
            .toBe('translateY(20px)');

        fireEvent.touchEnd(handle, { touches: [], targetTouches: [], changedTouches: [moveTouch] });

        expect(onClose)
            .not.toHaveBeenCalled();
        expect(sheet.style.transform)
            .toBe('');
    });

    it('drags to close from the body only when scrolled to the top and preserves upward scrolling', () => {
        const onClose = vi.fn();
        const view = render(<SheetHarness isOpen onClose={onClose} />);
        const body = view.container.querySelector<HTMLDivElement>('.sheet-body');
        const content = screen.getByText('Sheet content');

        if (body === null) {
            throw new Error('The sheet body is missing');
        }

        // Swiping up to scroll down must not be prevented or drag the sheet.
        const upward = touchDrag(content, 240, 100);

        expect(upward.moveDefaultPrevented)
            .toBe(false);
        expect(onClose)
            .not.toHaveBeenCalled();

        // Body scrolled past top: dragging down must scroll content instead of closing the sheet.
        body.scrollTop = 40;
        const scrolledDown = touchDrag(content, 100, 260);

        expect(scrolledDown.moveDefaultPrevented)
            .toBe(false);
        expect(onClose)
            .not.toHaveBeenCalled();

        // Body at top: dragging down calls preventDefault on touchmove and closes the sheet.
        body.scrollTop = 0;
        const atTop = touchDrag(content, 100, 260);

        expect(atTop.moveDefaultPrevented)
            .toBe(true);
        expect(onClose)
            .toHaveBeenCalledTimes(1);
    });

    it('checks nested scrollable ancestors so dragging inside a scrolled inner list does not close the sheet', () => {
        const onClose = vi.fn();
        const view = render(<SheetHarness isOpen onClose={onClose} />);
        const body = view.container.querySelector<HTMLDivElement>('.sheet-body');
        const nested = screen.getByTestId('nested-scroller');
        const nestedItem = screen.getByText('Nested item');

        if (body === null) {
            throw new Error('The sheet body is missing');
        }

        body.scrollTop = 0;
        Object.defineProperty(nested, 'scrollHeight', { configurable: true, value: 400 });
        Object.defineProperty(nested, 'clientHeight', { configurable: true, value: 100 });
        nested.scrollTop = 60;

        const whileNestedScrolled = touchDrag(nestedItem, 100, 260);

        expect(whileNestedScrolled.moveDefaultPrevented)
            .toBe(false);
        expect(onClose)
            .not.toHaveBeenCalled();

        nested.scrollTop = 0;
        const whenNestedAtTop = touchDrag(nestedItem, 100, 260);

        expect(whenNestedAtTop.moveDefaultPrevented)
            .toBe(true);
        expect(onClose)
            .toHaveBeenCalledTimes(1);
    });

    it('suppresses a synthetic click fired in a later task after dragging down on a row button', async () => {
        vi.useFakeTimers();
        const onClose = vi.fn();
        const onRowClick = vi.fn();

        render(<SheetHarness isOpen onClose={onClose} onRowClick={onRowClick} />);

        const rowButton = screen.getByRole('button', { name: 'Row action' });

        // Short drag starting on the row button springs back and must not click the row in the next macrotask.
        touchDrag(rowButton, 100, 125);
        expect(onClose)
            .not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(20);
        fireEvent.click(rowButton);

        expect(onRowClick)
            .not.toHaveBeenCalled();

        // A real tap later still works normally.
        await vi.advanceTimersByTimeAsync(500);
        fireEvent.click(rowButton);
        expect(onRowClick)
            .toHaveBeenCalledTimes(1);
    });

    it('supports mouse drag on the grab handle as well', () => {
        const onClose = vi.fn();
        const view = render(<SheetHarness isOpen onClose={onClose} />);
        const handle = view.container.querySelector('[data-sheet-handle="true"]');

        if (handle === null) {
            throw new Error('The sheet handle is missing');
        }

        fireEvent.pointerDown(handle, { button: 0, pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 100 });
        fireEvent.pointerMove(window, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 240 });
        fireEvent.pointerUp(window, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 240 });

        expect(onClose)
            .toHaveBeenCalledTimes(1);
    });
});
