import { useEffect } from 'react';
import type { RefObject } from 'react';

interface TouchPoint {
    x: number;
    y: number;
}

interface UsageSwipeUpOptions {
    containerRef: RefObject<HTMLElement | null>;
    // False when the sheet is already open or unavailable in this view.
    isEnabled: boolean;
    onOpen: () => void;
}

interface SwipeUpState {
    start: TouchPoint | undefined;
    isCancelled: boolean;
}

const MIN_SWIPE_UP_DISTANCE_PX = 44;
const DIRECTION_LOCK_PX = 10;
// Leaves the bottom bezel clear for the Android system home gesture while keeping the usage strip reachable.
const SYSTEM_BOTTOM_EDGE_GUARD_PX = 12;
const SCROLL_TOLERANCE_PX = 1;
const START_ZONE_SELECTOR = '.usage-strip, .composer';
const EXCLUDED_SELECTOR = '[role="dialog"], [role="menu"], [role="listbox"], .scrim, .popover-menu-scrim, .popover-menu-popover, .composer-commands, .composer-mentions';

function readTouchPoint(touch: Touch | undefined): TouchPoint | undefined {
    if (touch === undefined) {
        return undefined;
    }

    return { x: touch.clientX, y: touch.clientY };
}

function isInsideBottomEdge(clientY: number): boolean {
    const viewportHeight = window.innerHeight;

    return viewportHeight > SYSTEM_BOTTOM_EDGE_GUARD_PX * 2 && clientY > viewportHeight - SYSTEM_BOTTOM_EDGE_GUARD_PX;
}

function hasActiveSelection(element: Element): boolean {
    if (element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement) {
        if (element.selectionStart !== null && element.selectionEnd !== null && element.selectionStart !== element.selectionEnd) {
            return true;
        }
    }

    const selection = window.getSelection();
    const selectionText = selection === null ? '' : selection.toString();

    return selectionText.length > 0;
}

function isScrollableTextArea(element: Element): boolean {
    if (!(element instanceof HTMLTextAreaElement)) {
        return false;
    }

    return element.scrollHeight > element.clientHeight + SCROLL_TOLERANCE_PX;
}

function canStartSwipeUp(target: EventTarget | null, clientY: number): boolean {
    if (!(target instanceof Element)) {
        return false;
    }

    if (isInsideBottomEdge(clientY)) {
        return false;
    }

    if (target.closest(START_ZONE_SELECTOR) === null || target.closest(EXCLUDED_SELECTOR) !== null) {
        return false;
    }

    if (hasActiveSelection(target) || isScrollableTextArea(target)) {
        return false;
    }

    return true;
}

function isUpwardSwipe(start: TouchPoint, end: TouchPoint): boolean {
    const distanceX = end.x - start.x;
    const distanceY = end.y - start.y;
    const upwardDistance = -distanceY;

    return upwardDistance >= MIN_SWIPE_UP_DISTANCE_PX && upwardDistance > Math.abs(distanceX) * 2;
}

// Opens the quota and models sheet on a clear upward swipe starting in the usage strip or composer area.
// Swipes over the message list are ignored so message scrolling is untouched, and normal taps keep working.
function useUsageSwipeUp({ containerRef, isEnabled, onOpen }: UsageSwipeUpOptions): void {
    useEffect(() => {
        const container = containerRef.current;

        if (container === null || !isEnabled) {
            return;
        }

        const swipe: SwipeUpState = { start: undefined, isCancelled: false };
        const reset = (): void => {
            swipe.start = undefined;
            swipe.isCancelled = false;
        };

        const onTouchStart = (event: TouchEvent): void => {
            reset();

            if (event.touches.length !== 1) {
                return;
            }

            const point = readTouchPoint(event.touches[0]);

            if (point === undefined || !canStartSwipeUp(event.target, point.y)) {
                return;
            }

            swipe.start = point;
        };

        const onTouchMove = (event: TouchEvent): void => {
            if (swipe.start === undefined || swipe.isCancelled) {
                return;
            }

            if (event.touches.length !== 1) {
                swipe.isCancelled = true;

                return;
            }

            const current = readTouchPoint(event.touches[0]);

            if (current === undefined) {
                return;
            }

            const distanceX = Math.abs(current.x - swipe.start.x);
            const distanceY = current.y - swipe.start.y;

            // Cancel if the finger moves sideways or downward before moving upward.
            if ((distanceX >= DIRECTION_LOCK_PX && distanceX > Math.abs(distanceY)) || distanceY >= DIRECTION_LOCK_PX) {
                swipe.isCancelled = true;
            }
        };

        const onTouchEnd = (event: TouchEvent): void => {
            const start = swipe.start;
            const isCancelled = swipe.isCancelled;

            reset();

            if (start === undefined || isCancelled) {
                return;
            }

            const end = readTouchPoint(event.changedTouches[0]);

            if (end === undefined || !isUpwardSwipe(start, end)) {
                return;
            }

            // Suppress a click on the button or field under the swipe start once the upward swipe succeeded.
            event.preventDefault();
            onOpen();
        };

        container.addEventListener('touchstart', onTouchStart, { passive: true });
        container.addEventListener('touchmove', onTouchMove, { passive: true });
        container.addEventListener('touchend', onTouchEnd, { passive: false });
        container.addEventListener('touchcancel', reset, { passive: true });

        return () => {
            container.removeEventListener('touchstart', onTouchStart);
            container.removeEventListener('touchmove', onTouchMove);
            container.removeEventListener('touchend', onTouchEnd);
            container.removeEventListener('touchcancel', reset);
        };
    }, [containerRef, isEnabled, onOpen]);
}

export { MIN_SWIPE_UP_DISTANCE_PX, SYSTEM_BOTTOM_EDGE_GUARD_PX, isUpwardSwipe, useUsageSwipeUp };
export type { UsageSwipeUpOptions };
