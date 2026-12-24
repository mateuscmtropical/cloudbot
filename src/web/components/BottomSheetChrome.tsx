import { useEffect, useRef } from 'react';
import type { ReactElement, ReactNode, RefObject } from 'react';

import { useBottomSheetDrag } from '../useBottomSheetDrag.ts';

interface BottomSheetChromeProps {
    isOpen: boolean;
    onClose: () => void;
    sheetRef: RefObject<HTMLElement | null>;
    children: ReactNode;
    hasHandle?: boolean;
    bodyClassName?: string;
}

// Shared sheet layout: a fixed top cap with top padding and grab handle above a scrollable body,
// so scrolled content never slips under the rounded top corners and dragging down closes the sheet.
function BottomSheetChrome({ isOpen, onClose, sheetRef, children, hasHandle = true, bodyClassName }: BottomSheetChromeProps): ReactElement {
    const handleRef = useRef<HTMLDivElement>(null);
    const bodyRef = useRef<HTMLDivElement>(null);
    const bodyClass = bodyClassName === undefined ? 'sheet-body' : `sheet-body ${bodyClassName}`;

    useBottomSheetDrag({ isOpen, isEnabled: hasHandle, onClose, sheetRef, handleRef, bodyRef });

    // Reset scroll position when closed so the next open starts from the top.
    useEffect(() => {
        if (!isOpen && bodyRef.current !== null) {
            bodyRef.current.scrollTop = 0;
        }
    }, [isOpen]);

    return (
        <>
            {hasHandle
                ? (
                        <div ref={handleRef} className="sheet-header" data-sheet-handle="true">
                            <span className="sheet-handle" aria-hidden="true" />
                        </div>
                    )
                : null}
            <div ref={bodyRef} className={bodyClass}>
                {children}
            </div>
        </>
    );
}

export { BottomSheetChrome };
export type { BottomSheetChromeProps };
