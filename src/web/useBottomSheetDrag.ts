import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';

interface BottomSheetDragOptions {
    isOpen: boolean;
    isEnabled?: boolean;
    onClose: () => void;
    sheetRef: RefObject<HTMLElement | null>;
    handleRef: RefObject<HTMLElement | null>;
    bodyRef: RefObject<HTMLElement | null>;
}

interface DragSession {
    kind: 'touch' | 'pointer';
    id: number;
    startX: number;
    startY: number;
    startTime: number;
    fromHandle: boolean;
    target: Element;
    decided: boolean;
    isDragging: boolean;
    offset: number;
}

const HANDLE_START_PX = 4;
const BODY_START_PX = 6;
const MAX_CLOSE_DISTANCE_PX = 100;
const CLOSE_HEIGHT_RATIO = 0.25;
const FLICK_DISTANCE_PX = 40;
const FLICK_VELOCITY_PX_PER_MS = 0.5;
const NARROW_VIEWPORT_PX = 720;
// A synthetic click after touch/pointer release arrives in a later macrotask, so suppress clicks briefly after a real drag.
const CLICK_SUPPRESS_MS = 400;
const FORM_CONTROL_SELECTOR = 'input, textarea, select, option';

function isNarrowViewport(): boolean {
    return typeof window !== 'undefined' && window.innerWidth <= NARROW_VIEWPORT_PX;
}

function shouldCloseAfterDrag(offset: number, sheetHeight: number, elapsedMs: number): boolean {
    const heightThreshold = sheetHeight > 0 ? sheetHeight * CLOSE_HEIGHT_RATIO : MAX_CLOSE_DISTANCE_PX;
    const distanceThreshold = Math.min(MAX_CLOSE_DISTANCE_PX, heightThreshold);

    if (offset >= distanceThreshold) {
        return true;
    }

    if (offset >= FLICK_DISTANCE_PX && elapsedMs > 0) {
        const velocity = offset / elapsedMs;

        return velocity >= FLICK_VELOCITY_PX_PER_MS;
    }

    return false;
}

function resetSheetTransform(sheet: HTMLElement): void {
    sheet.style.transition = '';
    sheet.style.transform = '';
    delete sheet.dataset.dragging;
}

// Checks whether any vertically scrollable element from target up through body is scrolled past the top.
function hasScrolledAncestor(target: Element, body: HTMLElement | null): boolean {
    let current: Element | null = target;

    // Walking the DOM parent chain cannot be expressed with array methods.
    // eslint-disable-next-line no-restricted-syntax
    while (current !== null) {
        const style = window.getComputedStyle(current);
        const isScrollable = /^(auto|scroll|overlay)$/.test(style.overflowY) && current.scrollHeight > current.clientHeight;

        if (isScrollable && current.scrollTop > 0) {
            return true;
        }

        if (current === body) {
            return current.scrollTop > 0;
        }

        current = current.parentElement;
    }

    return body !== null && body.scrollTop > 0;
}

function findTouchById(touches: TouchList, identifier: number): Touch | undefined {
    const list = Array.from(touches);

    return list.find(touch => touch.identifier === identifier);
}

// Drag down on the grab handle, or on the content when every scrollable ancestor up through the body is at scrollTop 0,
// to close a bottom sheet. Uses non-passive touchmove listeners so Android Chrome does not hijack the pan with pointercancel.
// A short drag clears the inline transform so CSS springs it smoothly back.
function useBottomSheetDrag({ isOpen, isEnabled = true, onClose, sheetRef, handleRef, bodyRef }: BottomSheetDragOptions): void {
    const onCloseRef = useRef(onClose);

    useEffect(() => {
        onCloseRef.current = onClose;
    });

    useEffect(() => {
        const sheet = sheetRef.current;

        if (!isOpen || !isEnabled || sheet === null) {
            return undefined;
        }

        const dragState: {
            session: DragSession | undefined;
            suppressClickUntil: number;
            suppressTimer: number | undefined;
        } = {
            session: undefined,
            suppressClickUntil: 0,
            suppressTimer: undefined,
        };

        const armClickSuppression = (): void => {
            if (dragState.suppressTimer !== undefined) {
                window.clearTimeout(dragState.suppressTimer);
            }

            dragState.suppressClickUntil = Date.now() + CLICK_SUPPRESS_MS;
            dragState.suppressTimer = window.setTimeout(() => {
                dragState.suppressClickUntil = 0;
                dragState.suppressTimer = undefined;
            }, CLICK_SUPPRESS_MS);
        };

        const finishSession = (shouldCheckClose: boolean, eventTime: number): void => {
            const session = dragState.session;

            if (session === undefined) {
                return;
            }

            dragState.session = undefined;

            if (!session.isDragging) {
                return;
            }

            const rect = sheet.getBoundingClientRect();
            const elapsedMs = Math.max(1, eventTime - session.startTime);
            const willClose = shouldCheckClose && shouldCloseAfterDrag(session.offset, rect.height, elapsedMs);

            resetSheetTransform(sheet);
            armClickSuppression();

            if (willClose) {
                onCloseRef.current();
            }
        };

        const canStartFromTarget = (target: Element, isTouch: boolean): { allowed: boolean; fromHandle: boolean } => {
            const handle = handleRef.current;
            const fromHandle = handle !== null && handle.contains(target);

            if (fromHandle) {
                return { allowed: true, fromHandle: true };
            }

            if (!isTouch && !isNarrowViewport()) {
                return { allowed: false, fromHandle: false };
            }

            if (target.closest(FORM_CONTROL_SELECTOR) !== null) {
                return { allowed: false, fromHandle: false };
            }

            if (hasScrolledAncestor(target, bodyRef.current)) {
                return { allowed: false, fromHandle: false };
            }

            return { allowed: true, fromHandle: false };
        };

        const updateDrag = (session: DragSession, clientX: number, clientY: number, preventNativeScroll: () => void): void => {
            const deltaX = clientX - session.startX;
            const deltaY = clientY - session.startY;

            if (!session.decided) {
                if (deltaY < 0) {
                    if (!session.fromHandle) {
                        session.decided = true;
                        session.isDragging = false;
                    }

                    return;
                }

                const threshold = session.fromHandle ? HANDLE_START_PX : BODY_START_PX;

                if (Math.abs(deltaX) > Math.abs(deltaY) && Math.abs(deltaX) >= threshold) {
                    session.decided = true;
                    session.isDragging = false;

                    return;
                }

                if (deltaY < threshold) {
                    // Prevent Android Chrome from claiming the pan on the first tiny downward move while already at scrollTop 0.
                    if (deltaY > 0 && deltaY >= Math.abs(deltaX) && (session.fromHandle || !hasScrolledAncestor(session.target, bodyRef.current))) {
                        preventNativeScroll();
                    }

                    return;
                }

                if (!session.fromHandle && hasScrolledAncestor(session.target, bodyRef.current)) {
                    session.decided = true;
                    session.isDragging = false;

                    return;
                }

                session.decided = true;
                session.isDragging = true;
                sheet.dataset.dragging = 'true';
                sheet.style.transition = 'none';
            }

            if (!session.isDragging) {
                return;
            }

            const offset = Math.max(0, deltaY);

            session.offset = offset;
            sheet.style.transform = `translateY(${String(offset)}px)`;
            preventNativeScroll();
        };

        // Touch path: non-passive touchmove stops Android Chrome from hijacking the downward pan at scrollTop 0.
        const handleTouchStart = (event: TouchEvent): void => {
            if (event.touches.length !== 1 || dragState.session !== undefined) {
                return;
            }

            const touch = event.touches[0];
            const target = event.target instanceof Element ? event.target : null;

            if (touch === undefined || target === null) {
                return;
            }

            const check = canStartFromTarget(target, true);

            if (!check.allowed) {
                return;
            }

            dragState.session = {
                kind: 'touch',
                id: touch.identifier,
                startX: touch.clientX,
                startY: touch.clientY,
                startTime: event.timeStamp,
                fromHandle: check.fromHandle,
                target,
                decided: false,
                isDragging: false,
                offset: 0,
            };
        };

        const handleTouchMove = (event: TouchEvent): void => {
            const session = dragState.session;

            if (session === undefined || session.kind !== 'touch') {
                return;
            }

            if (event.touches.length !== 1) {
                finishSession(false, event.timeStamp);

                return;
            }

            const touch = findTouchById(event.touches, session.id);

            if (touch === undefined) {
                return;
            }

            updateDrag(session, touch.clientX, touch.clientY, () => {
                if (event.cancelable) {
                    event.preventDefault();
                }
            });
        };

        const handleTouchEnd = (event: TouchEvent): void => {
            const session = dragState.session;

            if (session === undefined || session.kind !== 'touch') {
                return;
            }

            const ended = findTouchById(event.changedTouches, session.id);

            if (ended === undefined) {
                return;
            }

            finishSession(true, event.timeStamp);
        };

        const handleTouchCancel = (event: TouchEvent): void => {
            const session = dragState.session;

            if (session === undefined || session.kind !== 'touch') {
                return;
            }

            finishSession(false, event.timeStamp);
        };

        // Pointer path for mouse/pen (touch is handled by the touch listeners above to prevent browser pan takeover).
        const handlePointerDown = (event: PointerEvent): void => {
            if (event.pointerType === 'touch' || event.button !== 0 || dragState.session !== undefined) {
                return;
            }

            const target = event.target instanceof Element ? event.target : null;

            if (target === null) {
                return;
            }

            const check = canStartFromTarget(target, false);

            if (!check.allowed) {
                return;
            }

            dragState.session = {
                kind: 'pointer',
                id: event.pointerId,
                startX: event.clientX,
                startY: event.clientY,
                startTime: event.timeStamp,
                fromHandle: check.fromHandle,
                target,
                decided: false,
                isDragging: false,
                offset: 0,
            };
        };

        const handlePointerMove = (event: PointerEvent): void => {
            const session = dragState.session;

            if (session === undefined || session.kind !== 'pointer' || event.pointerId !== session.id) {
                return;
            }

            updateDrag(session, event.clientX, event.clientY, () => {
                event.preventDefault();
            });
        };

        const handlePointerUp = (event: PointerEvent): void => {
            const session = dragState.session;

            if (session === undefined || session.kind !== 'pointer' || event.pointerId !== session.id) {
                return;
            }

            finishSession(true, event.timeStamp);
        };

        const handlePointerCancel = (event: PointerEvent): void => {
            const session = dragState.session;

            if (session === undefined || session.kind !== 'pointer' || event.pointerId !== session.id) {
                return;
            }

            finishSession(false, event.timeStamp);
        };

        // Prevents releasing a drag over a button or row from also clicking it in the subsequent click task.
        const handleClickCapture = (event: MouseEvent): void => {
            if (Date.now() <= dragState.suppressClickUntil) {
                dragState.suppressClickUntil = 0;

                if (dragState.suppressTimer !== undefined) {
                    window.clearTimeout(dragState.suppressTimer);
                    dragState.suppressTimer = undefined;
                }

                event.preventDefault();
                event.stopPropagation();
            }
        };

        sheet.addEventListener('touchstart', handleTouchStart, { passive: true });
        sheet.addEventListener('touchmove', handleTouchMove, { passive: false });
        sheet.addEventListener('touchend', handleTouchEnd, { passive: true });
        sheet.addEventListener('touchcancel', handleTouchCancel, { passive: true });
        sheet.addEventListener('pointerdown', handlePointerDown);
        window.addEventListener('pointermove', handlePointerMove, { passive: false });
        window.addEventListener('pointerup', handlePointerUp);
        window.addEventListener('pointercancel', handlePointerCancel);
        sheet.addEventListener('click', handleClickCapture, true);

        return () => {
            if (dragState.suppressTimer !== undefined) {
                window.clearTimeout(dragState.suppressTimer);
            }

            resetSheetTransform(sheet);
            sheet.removeEventListener('touchstart', handleTouchStart);
            sheet.removeEventListener('touchmove', handleTouchMove);
            sheet.removeEventListener('touchend', handleTouchEnd);
            sheet.removeEventListener('touchcancel', handleTouchCancel);
            sheet.removeEventListener('pointerdown', handlePointerDown);
            window.removeEventListener('pointermove', handlePointerMove);
            window.removeEventListener('pointerup', handlePointerUp);
            window.removeEventListener('pointercancel', handlePointerCancel);
            sheet.removeEventListener('click', handleClickCapture, true);
        };
    }, [bodyRef, handleRef, isEnabled, isOpen, sheetRef]);
}

export { hasScrolledAncestor, shouldCloseAfterDrag, useBottomSheetDrag };
export type { BottomSheetDragOptions };
