// @vitest-environment happy-dom
import { cleanup, render } from '@testing-library/react';
import { useRef } from 'react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useUsageSwipeUp } from './useUsageSwipeUp.ts';

function touchEvent(type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel', clientX: number, clientY: number, touchCount = 1): Event {
    const event = new Event(type, { bubbles: true, cancelable: true });
    const touch = { clientX, clientY };
    const touches = type === 'touchend' || type === 'touchcancel'
        ? []
        : Array.from({ length: touchCount }, () => touch);
    const changedTouches = [touch];

    Object.defineProperty(event, 'touches', { value: touches });
    Object.defineProperty(event, 'changedTouches', { value: changedTouches });

    return event;
}

function swipe(target: Element, startX: number, startY: number, endX: number, endY: number): Event {
    target.dispatchEvent(touchEvent('touchstart', startX, startY));
    target.dispatchEvent(touchEvent('touchmove', (startX + endX) / 2, (startY + endY) / 2));

    const endEvent = touchEvent('touchend', endX, endY);

    target.dispatchEvent(endEvent);

    return endEvent;
}

function Harness({ isEnabled = true, onOpen }: { isEnabled?: boolean; onOpen: () => void }): ReactElement {
    const containerRef = useRef<HTMLElement>(null);

    useUsageSwipeUp({ containerRef, isEnabled, onOpen });

    return (
        <section ref={containerRef} className="conversation">
            <div className="message-list">
                <p>Message one</p>
            </div>
            <div className="composer">
                <button type="button" className="scrim popover-menu-scrim" aria-label="Close" />
                <textarea className="composer-input" defaultValue="hello world" />
                <button type="button" className="send-button">Send</button>
            </div>
            <button type="button" className="usage-strip">Claude Sonnet</button>
        </section>
    );
}

describe('useUsageSwipeUp', () => {
    beforeEach(() => {
        Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
    });

    afterEach(() => {
        cleanup();
    });

    it('opens the sheet on a clear upward swipe starting on the usage strip', () => {
        const onOpen = vi.fn();
        const { container } = render(<Harness onOpen={onOpen} />);
        const strip = container.querySelector('.usage-strip');

        if (strip === null) {
            throw new Error('Usage strip missing');
        }

        const endEvent = swipe(strip, 180, 770, 180, 700);

        expect(onOpen)
            .toHaveBeenCalledTimes(1);
        expect(endEvent.defaultPrevented)
            .toBe(true);
    });

    it('opens the sheet on an upward swipe starting on the composer area', () => {
        const onOpen = vi.fn();
        const { container } = render(<Harness onOpen={onOpen} />);
        const composer = container.querySelector('.composer');

        if (composer === null) {
            throw new Error('Composer missing');
        }

        swipe(composer, 180, 720, 185, 650);

        expect(onOpen)
            .toHaveBeenCalledTimes(1);
    });

    it('ignores swipes starting on the message list so scrolling stays untouched', () => {
        const onOpen = vi.fn();
        const { container } = render(<Harness onOpen={onOpen} />);
        const messageList = container.querySelector('.message-list');

        if (messageList === null) {
            throw new Error('Message list missing');
        }

        swipe(messageList, 180, 500, 180, 380);

        expect(onOpen)
            .not.toHaveBeenCalled();
    });

    it('ignores touches starting inside the bottom system home gesture edge', () => {
        const onOpen = vi.fn();
        const { container } = render(<Harness onOpen={onOpen} />);
        const strip = container.querySelector('.usage-strip');

        if (strip === null) {
            throw new Error('Usage strip missing');
        }

        swipe(strip, 180, 795, 180, 700);

        expect(onOpen)
            .not.toHaveBeenCalled();
    });

    it('does not trigger on short taps, sideways drags, downward drags or cancelled touches', () => {
        const onOpen = vi.fn();
        const { container } = render(<Harness onOpen={onOpen} />);
        const strip = container.querySelector('.usage-strip');

        if (strip === null) {
            throw new Error('Usage strip missing');
        }

        const tapEnd = swipe(strip, 180, 770, 180, 766);

        expect(tapEnd.defaultPrevented)
            .toBe(false);
        swipe(strip, 180, 770, 260, 750);
        swipe(strip, 180, 700, 180, 770);

        strip.dispatchEvent(touchEvent('touchstart', 180, 770));
        strip.dispatchEvent(touchEvent('touchcancel', 180, 700));
        strip.dispatchEvent(touchEvent('touchend', 180, 700));

        expect(onOpen)
            .not.toHaveBeenCalled();
    });

    it('ignores swipes inside a scrollable textarea or while text is selected', () => {
        const onOpen = vi.fn();
        const { container } = render(<Harness onOpen={onOpen} />);
        const textArea = container.querySelector<HTMLTextAreaElement>('.composer-input');

        if (textArea === null) {
            throw new Error('Textarea missing');
        }

        Object.defineProperty(textArea, 'scrollHeight', { configurable: true, value: 120 });
        Object.defineProperty(textArea, 'clientHeight', { configurable: true, value: 60 });
        swipe(textArea, 180, 720, 180, 640);

        expect(onOpen)
            .not.toHaveBeenCalled();

        Object.defineProperty(textArea, 'scrollHeight', { configurable: true, value: 40 });
        Object.defineProperty(textArea, 'clientHeight', { configurable: true, value: 40 });
        textArea.setSelectionRange(0, 5);
        swipe(textArea, 180, 720, 180, 640);

        expect(onOpen)
            .not.toHaveBeenCalled();
    });

    it('ignores swipes on a popover scrim rendered inside the composer', () => {
        const onOpen = vi.fn();
        const { container } = render(<Harness onOpen={onOpen} />);
        const scrim = container.querySelector('.popover-menu-scrim');

        if (scrim === null) {
            throw new Error('Scrim missing');
        }

        const endEvent = swipe(scrim, 180, 300, 180, 180);

        expect(onOpen)
            .not.toHaveBeenCalled();
        expect(endEvent.defaultPrevented)
            .toBe(false);
    });

    it('does nothing when disabled', () => {
        const onOpen = vi.fn();
        const { container } = render(<Harness isEnabled={false} onOpen={onOpen} />);
        const strip = container.querySelector('.usage-strip');

        if (strip === null) {
            throw new Error('Usage strip missing');
        }

        swipe(strip, 180, 770, 180, 700);

        expect(onOpen)
            .not.toHaveBeenCalled();
    });
});
