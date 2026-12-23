import { useLayoutEffect, useRef } from 'react';
import type { ReactElement, RefObject } from 'react';

import type { TextPart } from '../slashCommands.ts';

interface ComposerHighlightProps {
    parts: TextPart[];
    textAreaRef: RefObject<HTMLTextAreaElement | null>;
}

// A textarea paints all its text in one color. So while the text names a command, this copy behind it paints the words and
// the textarea hides only its own (see .composer-input.has-commands). The textarea keeps the text, the caret, the
// selection, the undo history and the keyboard of the phone, and a screen reader reads only the textarea.
function ComposerHighlight({ parts, textAreaRef }: ComposerHighlightProps): ReactElement {
    const copyRef = useRef<HTMLDivElement>(null);

    useLayoutEffect(() => {
        const textArea = textAreaRef.current;
        const copy = copyRef.current;

        if (textArea === null || copy === null) {
            return;
        }

        const follow = (): void => {
            // A scrollbar makes the lines of the textarea shorter, so the copy leaves the same room.
            const scrollbarWidth = textArea.offsetWidth - textArea.clientWidth;

            copy.style.right = `${scrollbarWidth.toString()}px`;
            copy.scrollTop = textArea.scrollTop;
        };
        const sizeObserver = new ResizeObserver(follow);

        follow();
        sizeObserver.observe(textArea);
        textArea.addEventListener('scroll', follow);

        return () => {
            sizeObserver.disconnect();
            textArea.removeEventListener('scroll', follow);
        };
    }, [parts, textAreaRef]);

    return (
        <div ref={copyRef} className="composer-highlight" aria-hidden="true">
            {parts.map((part, index) => (part.isCommand
                ? <span key={index} className="composer-highlight-command">{part.text}</span>
                : part.text))}
            {/* A last line with no text has no height in a div. This invisible character gives it one, like in a textarea. */}
            {'\u200b'}
        </div>
    );
}

export { ComposerHighlight };
