// @vitest-environment happy-dom
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

import { readSwipe, useSwipeMenu } from './useSwipeMenu.ts';
import type { SwipePanels } from './useSwipeMenu.ts';

interface FakeTouch {
    clientX: number;
    clientY: number;
}

interface SwipePanelSpies {
    setIsListOpen: Mock;
    setIsDetailsOpen: Mock;
}

function touchEvent(type: 'touchstart' | 'touchend', clientX: number): Event {
    const event = new Event(type, { bubbles: true });
    const point: FakeTouch = { clientX, clientY: 300 };

    Object.defineProperty(event, 'touches', { value: type === 'touchstart' ? [point] : [] });
    Object.defineProperty(event, 'changedTouches', { value: [point] });

    return event;
}

function touchMoveEvent(clientX: number): Event {
    const event = new Event('touchmove', { bubbles: true });
    const point: FakeTouch = { clientX, clientY: 300 };

    Object.defineProperty(event, 'touches', { value: [point] });

    return event;
}

function swipeOn(element: Element, startX: number, endX: number): void {
    const start = touchEvent('touchstart', startX);
    const end = touchEvent('touchend', endX);

    element.dispatchEvent(start);
    element.dispatchEvent(end);
}

function swipeRightOn(element: Element): void {
    swipeOn(element, 20, 200);
}

function swipeLeftOn(element: Element): void {
    swipeOn(element, 200, 20);
}

describe('readSwipe', () => {
    it('reads a long horizontal drag to the right and to the left', () => {
        expect(readSwipe({ x: 20, y: 300 }, { x: 160, y: 310 }))
            .toBe('right');
        expect(readSwipe({ x: 200, y: 300 }, { x: 60, y: 290 }))
            .toBe('left');
    });

    it('ignores a short drag', () => {
        expect(readSwipe({ x: 20, y: 300 }, { x: 60, y: 300 }))
            .toBeUndefined();
    });

    it('ignores a drag that is mostly vertical or diagonal', () => {
        expect(readSwipe({ x: 20, y: 100 }, { x: 100, y: 400 }))
            .toBeUndefined();
        expect(readSwipe({ x: 20, y: 100 }, { x: 120, y: 200 }))
            .toBeUndefined();
    });
});

describe('useSwipeMenu', () => {
    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
        document.body.replaceChildren();
    });

    function renderPanels(state: Partial<SwipePanels> = {}): SwipePanelSpies {
        vi.stubGlobal('matchMedia', () => ({ matches: true }));
        const setIsListOpen = vi.fn();
        const setIsDetailsOpen = vi.fn();

        renderHook(() => {
            useSwipeMenu({ isListOpen: false, setIsListOpen, isDetailsOpen: false, setIsDetailsOpen, canOpenDetails: true, ...state });
        });

        return { setIsListOpen, setIsDetailsOpen };
    }

    function addParagraph(): HTMLElement {
        const paragraph = document.createElement('p');

        document.body.append(paragraph);

        return paragraph;
    }

    it('opens the list on a swipe to the right and the details on a swipe to the left', () => {
        const spies = renderPanels();
        const message = addParagraph();

        swipeRightOn(message);

        expect(spies.setIsListOpen)
            .toHaveBeenCalledWith(true);
        expect(spies.setIsDetailsOpen)
            .not.toHaveBeenCalled();

        swipeLeftOn(message);

        expect(spies.setIsDetailsOpen)
            .toHaveBeenCalledWith(true);
    });

    it('closes the open panel with the opposite swipe, and opens nothing with the same one', () => {
        const message = addParagraph();
        const withList = renderPanels({ isListOpen: true });

        swipeRightOn(message);

        expect(withList.setIsListOpen)
            .not.toHaveBeenCalled();

        swipeLeftOn(message);

        expect(withList.setIsListOpen)
            .toHaveBeenCalledWith(false);
        expect(withList.setIsDetailsOpen)
            .not.toHaveBeenCalled();

        cleanup();

        const withDetails = renderPanels({ isDetailsOpen: true });

        swipeLeftOn(message);

        expect(withDetails.setIsDetailsOpen)
            .not.toHaveBeenCalled();

        swipeRightOn(message);

        expect(withDetails.setIsDetailsOpen)
            .toHaveBeenCalledWith(false);
        expect(withDetails.setIsListOpen)
            .not.toHaveBeenCalled();
    });

    it('opens no details where there is no chat with a bot', () => {
        const spies = renderPanels({ canOpenDetails: false });

        swipeLeftOn(addParagraph());

        expect(spies.setIsDetailsOpen)
            .not.toHaveBeenCalled();
    });

    it('leaves a drag on the bot screen, a dialog or a field to them', () => {
        const spies = renderPanels();
        const screenPanel = document.createElement('section');
        const dialog = document.createElement('dialog');
        const dialogText = document.createElement('p');
        const field = document.createElement('select');

        screenPanel.className = 'desktop-panel';
        dialog.append(dialogText);
        document.body.append(screenPanel, dialog, field);

        [screenPanel, dialogText, field].forEach((element) => {
            swipeRightOn(element);
            swipeLeftOn(element);
        });

        expect(spies.setIsListOpen)
            .not.toHaveBeenCalled();
        expect(spies.setIsDetailsOpen)
            .not.toHaveBeenCalled();
    });

    it('leaves a drag inside anything that scrolls sideways to it, also at the end of its scroll', () => {
        const spies = renderPanels();
        const scroller = document.createElement('div');
        const chip = document.createElement('button');

        scroller.style.overflowX = 'auto';
        Object.defineProperty(scroller, 'scrollWidth', { value: 600 });
        Object.defineProperty(scroller, 'clientWidth', { value: 300 });
        scroller.scrollLeft = 300;
        scroller.append(chip);
        document.body.append(scroller);

        swipeRightOn(chip);
        swipeLeftOn(chip);

        expect(spies.setIsListOpen)
            .not.toHaveBeenCalled();
        expect(spies.setIsDetailsOpen)
            .not.toHaveBeenCalled();
    });

    it('moves the list with the finger and lets it go on release', () => {
        renderPanels();
        const list = document.createElement('aside');
        const message = addParagraph();
        const start = touchEvent('touchstart', 20);
        const move = touchMoveEvent(120);
        const end = touchEvent('touchend', 120);

        list.className = 'bot-list';
        document.body.append(list);
        message.dispatchEvent(start);
        message.dispatchEvent(move);

        expect(list.style.transform)
            .toBe('translateX(calc(-100% + 100px))');

        message.dispatchEvent(end);

        expect(list.style.transform)
            .toBe('');
    });

    it('still swipes on a scroller with nothing to scroll', () => {
        const spies = renderPanels();
        const scroller = document.createElement('div');

        scroller.style.overflowX = 'auto';
        Object.defineProperty(scroller, 'scrollWidth', { value: 300 });
        Object.defineProperty(scroller, 'clientWidth', { value: 300 });
        document.body.append(scroller);

        swipeRightOn(scroller);

        expect(spies.setIsListOpen)
            .toHaveBeenCalledWith(true);
    });

    it('opens Account on a right swipe across the bot list body, and returns to the list on a left swipe from Account', () => {
        const onOpenAccount = vi.fn();
        const onCloseAccountToList = vi.fn();
        const list = document.createElement('aside');
        const row = document.createElement('div');

        list.className = 'bot-list';
        list.append(row);
        document.body.append(list);

        renderPanels({ isListOpen: true, onOpenAccount });

        // Starting inside the bot list away from the left system-back edge opens Account and leans the list during drag.
        const start = touchEvent('touchstart', 60);
        const move = touchMoveEvent(150);
        const end = touchEvent('touchend', 180);

        row.dispatchEvent(start);
        row.dispatchEvent(move);
        expect(list.style.transform)
            .toBe('translateX(36px)');
        row.dispatchEvent(end);

        expect(list.style.transform)
            .toBe('');
        expect(onOpenAccount)
            .toHaveBeenCalledTimes(1);

        cleanup();
        renderPanels({ isListOpen: false, isAccountOpen: true, onCloseAccountToList });

        swipeLeftOn(addParagraph());
        expect(onCloseAccountToList)
            .toHaveBeenCalledTimes(1);
    });

    it('ignores right swipes that start in the Android system-back edge zone or outside the bot list', () => {
        const onOpenAccount = vi.fn();
        const list = document.createElement('aside');
        const row = document.createElement('div');
        const scrim = document.createElement('div');
        const dialog = document.createElement('dialog');
        const textNode = document.createTextNode('Confirm action');

        list.className = 'bot-list';
        list.append(row);
        dialog.append(textNode);
        document.body.append(list, scrim, dialog);

        renderPanels({ isListOpen: true, onOpenAccount });

        // Near the left edge (< 32 px): reserved for Android system back gesture.
        swipeOn(row, 12, 160);
        // Outside the bot list drawer (on the scrim): should not open Account.
        swipeOn(scrim, 80, 200);
        // A text node inside a dialog outside the bot list (as on WebKit/iOS Safari) must not open Account.
        textNode.dispatchEvent(touchEvent('touchstart', 80));
        textNode.dispatchEvent(touchEvent('touchend', 200));

        expect(onOpenAccount)
            .not.toHaveBeenCalled();
    });

    it('does not open Account when a vertical scroll drifts sideways', () => {
        const onOpenAccount = vi.fn();
        const list = document.createElement('aside');
        const row = document.createElement('div');

        list.className = 'bot-list';
        list.append(row);
        document.body.append(list);

        renderPanels({ isListOpen: true, onOpenAccount });

        const start = new Event('touchstart', { bubbles: true });
        const verticalMove = new Event('touchmove', { bubbles: true });
        const horizontalEnd = new Event('touchend', { bubbles: true });

        Object.defineProperty(start, 'touches', { value: [{ clientX: 60, clientY: 100 }] });
        Object.defineProperty(verticalMove, 'touches', { value: [{ clientX: 64, clientY: 140 }] });
        Object.defineProperty(horizontalEnd, 'touches', { value: [] });
        Object.defineProperty(horizontalEnd, 'changedTouches', { value: [{ clientX: 200, clientY: 145 }] });

        row.dispatchEvent(start);
        row.dispatchEvent(verticalMove);
        row.dispatchEvent(horizontalEnd);

        expect(onOpenAccount)
            .not.toHaveBeenCalled();
    });
});
