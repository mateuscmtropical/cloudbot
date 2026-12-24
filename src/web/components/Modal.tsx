import { useEffect, useRef } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { useBackButton } from '../useBackButton.ts';
import { BottomSheetChrome } from './BottomSheetChrome.tsx';

interface ModalProps {
    children: ReactNode;
    onClose: () => void;
    role?: 'dialog' | 'alertdialog';
    label?: string;
    labelledBy?: string;
    describedBy?: string;
    className?: string;
    // True by default so dialogs become draggable bottom sheets on narrow screens. Lightbox sets false.
    isSheet?: boolean;
}

// A native dialog. The browser keeps focus inside, makes the page behind inert and gives focus back when it closes.
// The parent mounts it to open it and unmounts it to close it.
function Modal({ children, onClose, role = 'dialog', label, labelledBy, describedBy, className, isSheet = true }: ModalProps): ReactElement {
    const dialogRef = useRef<HTMLDialogElement>(null);
    const baseClass = isSheet ? 'modal sheet-surface' : 'modal';
    const dialogClass = className === undefined ? baseClass : `${baseClass} ${className}`;

    // The back button closes the dialog, not the page behind it.
    useBackButton(true, onClose);

    useEffect(() => {
        const dialog = dialogRef.current;

        dialog?.showModal();

        return () => {
            dialog?.close();
        };
    }, []);

    return (
        <dialog
            ref={dialogRef}
            className={dialogClass}
            data-no-pull={isSheet ? 'true' : undefined}
            role={role}
            aria-label={label}
            aria-labelledby={labelledBy}
            aria-describedby={describedBy}
            onCancel={(event) => {
                event.preventDefault();
                onClose();
            }}
            // Chrome closes on a second Escape without asking. The check skips the close of the double mount in strict mode.
            onClose={() => {
                if (dialogRef.current?.open === false) {
                    onClose();
                }
            }}
            // The content fills the dialog, so only a click on the backdrop lands on the dialog itself.
            onClick={(event) => {
                if (event.target === event.currentTarget) {
                    onClose();
                }
            }}
        >
            {isSheet
                ? (
                        <BottomSheetChrome isOpen onClose={onClose} sheetRef={dialogRef} bodyClassName="modal-content">
                            {children}
                        </BottomSheetChrome>
                    )
                : <div className="modal-content">{children}</div>}
        </dialog>
    );
}

export { Modal };
export type { ModalProps };
