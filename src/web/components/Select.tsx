import type { KeyboardEvent, ReactElement, SelectHTMLAttributes } from 'react';

interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
    label: string;
}

// An older browser does not know :open and refuses the whole selector. Its list keeps the Escape key to itself.
function isListOpen(select: HTMLSelectElement): boolean {
    return typeof CSS !== 'undefined' && CSS.supports('selector(:open)') && select.matches(':open');
}

// Escape closes the list alone, not the menu around the select too.
function keepEscape(event: KeyboardEvent<HTMLSelectElement>): void {
    if (event.key === 'Escape' && isListOpen(event.currentTarget)) {
        event.stopPropagation();
    }
}

// A styled native select, so the keyboard and screen readers work for free. A browser with customizable selects (Chrome 135)
// also shows the list in the style of the app. Any other browser shows its own list.
function Select({ label, ...selectProps }: SelectProps): ReactElement {
    return <select onKeyDown={keepEscape} {...selectProps} className="select" aria-label={label} />;
}

export { Select };
export type { SelectProps };
