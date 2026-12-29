// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';

import type { SlashCommandSummary } from '../../shared/providerTypes.ts';
import type { DraftAttachment } from './Composer.tsx';
import { Composer } from './Composer.tsx';

interface RenderOptions {
    isRunning?: boolean;
    isUploading?: boolean;
    attachments?: DraftAttachment[];
    onSend?: (text: string) => void;
    onAttach?: (files: File[]) => void;
    onRemoveAttachment?: (attachmentId: string) => void;
    canAttach?: boolean;
    sentHistory?: string[];
    mentionNames?: string[];
    loadCommands?: () => Promise<SlashCommandSummary[]>;
}

const COMMANDS: SlashCommandSummary[] = [
    { name: 'report', description: 'Weekly report', kind: 'skill' },
    { name: 'review', description: 'Review the diff', kind: 'command' },
];

function renderComposer(options: RenderOptions = {}): HTMLTextAreaElement {
    render(
        <Composer
            botName="CloudBot"
            isRunning={options.isRunning ?? false}
            isUploading={options.isUploading ?? false}
            attachments={options.attachments ?? []}
            onSend={options.onSend ?? vi.fn()}
            onStop={vi.fn()}
            onAttach={options.onAttach ?? vi.fn()}
            onRemoveAttachment={options.onRemoveAttachment ?? vi.fn()}
            canAttach={options.canAttach ?? true}
            sentHistory={options.sentHistory}
            mentionNames={options.mentionNames}
            loadCommands={options.loadCommands}
        />,
    );

    return screen.getByPlaceholderText<HTMLTextAreaElement>('Ask CloudBot...');
}

describe('Composer', () => {
    afterEach(() => {
        cleanup();
    });

    it('opens a list on /, filters it, and the keys pick an entry without sending', async () => {
        const onSend = vi.fn();
        const textarea = renderComposer({ onSend, sentHistory: ['old'], loadCommands: () => Promise.resolve(COMMANDS) });

        fireEvent.change(textarea, { target: { value: '/' } });
        expect(await screen.findAllByRole('option'))
            .toHaveLength(2);

        fireEvent.keyDown(textarea, { key: 'ArrowDown' });
        expect(screen.getByRole('option', { selected: true }).textContent)
            .toContain('/review');

        fireEvent.change(textarea, { target: { value: '/rep' } });
        expect(screen.getByRole('option', { selected: true }).textContent)
            .toContain('/report');

        fireEvent.keyDown(textarea, { key: 'Enter' });
        expect(textarea.value)
            .toBe('/report ');
        expect(screen.queryByRole('listbox'))
            .toBeNull();
        expect(onSend)
            .not.toHaveBeenCalled();

        fireEvent.keyDown(textarea, { key: 'Enter' });
        expect(onSend)
            .toHaveBeenCalledWith('/report');
    });

    it('closes the command list with Escape, and a tap picks an entry and keeps the focus', async () => {
        const textarea = renderComposer({ loadCommands: () => Promise.resolve(COMMANDS) });

        fireEvent.change(textarea, { target: { value: '/' } });
        await screen.findByRole('listbox');
        fireEvent.keyDown(textarea, { key: 'Escape' });
        expect(screen.queryByRole('listbox'))
            .toBeNull();

        fireEvent.change(textarea, { target: { value: '' } });
        fireEvent.change(textarea, { target: { value: '/rev' } });

        const option = await screen.findByRole('option');

        // False means the press was prevented, so the message box keeps the focus.
        expect(fireEvent.mouseDown(option))
            .toBe(false);
        fireEvent.click(option);
        expect(textarea.value)
            .toBe('/review ');
        expect(document.activeElement)
            .toBe(textarea);
    });

    it('opens the list in the middle of the text, and the picked entry replaces only the word that was typed', async () => {
        const textarea = renderComposer({ loadCommands: () => Promise.resolve(COMMANDS) });

        fireEvent.change(textarea, { target: { value: 'please run /rev on it', selectionStart: 15, selectionEnd: 15 } });

        const option = await screen.findByRole('option');

        fireEvent.click(option);
        expect(textarea.value)
            .toBe('please run /review on it');
        expect(textarea.selectionStart)
            .toBe('please run /review '.length);
        expect(screen.queryByRole('listbox'))
            .toBeNull();
    });

    it('closes the list when the caret leaves the word, so the arrow keys and Enter work as usual', async () => {
        const onSend = vi.fn();
        const textarea = renderComposer({ onSend, loadCommands: () => Promise.resolve(COMMANDS) });

        fireEvent.change(textarea, { target: { value: 'please run /rev' } });
        await screen.findByRole('listbox');
        textarea.focus();
        textarea.setSelectionRange(3, 3);
        // React looks at the selection again when the press ends.
        fireEvent.mouseUp(textarea);
        expect(screen.queryByRole('listbox'))
            .toBeNull();

        fireEvent.keyDown(textarea, { key: 'Enter' });
        expect(onSend)
            .toHaveBeenCalledWith('please run /rev');
    });

    it('colors the commands it knows, anywhere in the text, and hides the copy from a screen reader', async () => {
        const textarea = renderComposer({ loadCommands: () => Promise.resolve(COMMANDS) });
        const readColored = (): (string | null)[] => {
            const colored = document.querySelectorAll('.composer-highlight-command');

            return Array.from(colored, element => element.textContent);
        };

        fireEvent.change(textarea, { target: { value: '/report then /review, not /etc/hosts or a/review' } });
        await waitFor(() => {
            expect(readColored())
                .toEqual(['/report', '/review']);
        });
        expect(document.querySelector('.composer-highlight[aria-hidden="true"]'))
            .not.toBeNull();
        expect(textarea.className)
            .toContain('has-commands');
        expect(textarea.value)
            .toBe('/report then /review, not /etc/hosts or a/review');

        fireEvent.change(textarea, { target: { value: 'nothing here' } });
        expect(document.querySelector('.composer-highlight'))
            .toBeNull();
        expect(textarea.className)
            .not.toContain('has-commands');
    });

    it('shows no list when nothing matches, and Enter sends the text', async () => {
        const onSend = vi.fn();
        const textarea = renderComposer({ onSend, loadCommands: () => Promise.resolve(COMMANDS) });

        fireEvent.change(textarea, { target: { value: '/' } });
        await screen.findByRole('listbox');
        fireEvent.change(textarea, { target: { value: '/zzz' } });
        expect(screen.queryByRole('listbox'))
            .toBeNull();

        fireEvent.keyDown(textarea, { key: 'Enter' });
        expect(onSend)
            .toHaveBeenCalledWith('/zzz');
    });

    it('attaches files dropped on the page, also while a turn runs, and ignores them when attaching is off', () => {
        const onAttach = vi.fn();
        const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });
        const dropFile = (): Event => {
            const event = new Event('drop', { bubbles: true, cancelable: true });

            Object.defineProperty(event, 'dataTransfer', { value: { files: [file], types: ['Files'] } });
            window.dispatchEvent(event);

            return event;
        };
        const props = { botName: 'CloudBot', isUploading: false, attachments: [], onSend: vi.fn(), onStop: vi.fn(), onAttach, onRemoveAttachment: vi.fn() };
        const { rerender } = render(<Composer {...props} isRunning={false} />);

        expect(dropFile().defaultPrevented)
            .toBe(true);
        expect(onAttach)
            .toHaveBeenCalledWith([file]);

        rerender(<Composer {...props} isRunning />);
        dropFile();
        expect(onAttach)
            .toHaveBeenCalledTimes(2);

        rerender(<Composer {...props} isRunning canAttach={false} />);
        onAttach.mockClear();

        // The browser must still not open the file in place of the app.
        expect(dropFile().defaultPrevented)
            .toBe(true);
        expect(onAttach).not.toHaveBeenCalled();
    });

    it('shows a drop target while files are dragged over the page, and hides it when the drag ends', () => {
        const props = { botName: 'CloudBot', isUploading: false, attachments: [], onSend: vi.fn(), onStop: vi.fn(), onAttach: vi.fn(), onRemoveAttachment: vi.fn() };
        const dragFiles = (type: 'dragenter' | 'dragleave' | 'drop'): void => {
            const event = new Event(type, { bubbles: true, cancelable: true });

            Object.defineProperty(event, 'dataTransfer', { value: { files: [], types: ['Files'] } });
            act(() => {
                window.dispatchEvent(event);
            });
        };

        render(<Composer {...props} isRunning={false} />);

        expect(screen.queryByText('Drop to attach'))
            .toBeNull();

        dragFiles('dragenter');
        dragFiles('dragenter');
        expect(screen.getByText('Drop to attach'))
            .toBeTruthy();

        // Moving from one element to another leaves one and enters another, so one leave keeps the target.
        dragFiles('dragleave');
        expect(screen.getByText('Drop to attach'))
            .toBeTruthy();

        dragFiles('dragleave');
        expect(screen.queryByText('Drop to attach'))
            .toBeNull();

        dragFiles('dragenter');
        dragFiles('drop');
        expect(screen.queryByText('Drop to attach'))
            .toBeNull();
    });

    it('keeps the drop target when the page renders again in the middle of a drag', () => {
        const props = { botName: 'CloudBot', isRunning: false, isUploading: false, attachments: [], onSend: vi.fn(), onStop: vi.fn(), onRemoveAttachment: vi.fn() };
        const dragFiles = (type: 'dragenter' | 'dragleave'): void => {
            const event = new Event(type, { bubbles: true, cancelable: true });

            Object.defineProperty(event, 'dataTransfer', { value: { files: [], types: ['Files'] } });
            act(() => {
                window.dispatchEvent(event);
            });
        };
        const { rerender } = render(<Composer {...props} onAttach={vi.fn()} />);

        dragFiles('dragenter');
        dragFiles('dragenter');
        // A new onAttach sets the listeners up again, like a render of the app does.
        rerender(<Composer {...props} onAttach={vi.fn()} />);
        dragFiles('dragleave');

        expect(screen.getByText('Drop to attach'))
            .toBeTruthy();

        act(() => {
            window.dispatchEvent(new Event('blur'));
        });
        expect(screen.queryByText('Drop to attach'))
            .toBeNull();
    });

    it('takes a drop while a turn runs, and says so when attaching is off', () => {
        const props = { botName: 'CloudBot', isUploading: false, attachments: [], onSend: vi.fn(), onStop: vi.fn(), onAttach: vi.fn(), onRemoveAttachment: vi.fn() };
        const event = new Event('dragenter', { bubbles: true, cancelable: true });

        Object.defineProperty(event, 'dataTransfer', { value: { files: [], types: ['Files'] } });
        const { rerender } = render(<Composer {...props} isRunning />);

        act(() => {
            window.dispatchEvent(event);
        });

        expect(screen.getByText('Drop to attach'))
            .toBeTruthy();

        rerender(<Composer {...props} isRunning canAttach={false} />);

        expect(screen.getByText('Attaching files is off here').parentElement?.className)
            .toContain('is-refused');
    });

    it('sends the draft when Enter is pressed', () => {
        const onSend = vi.fn();
        const textarea = renderComposer({ onSend });

        fireEvent.change(textarea, { target: { value: 'hello' } });
        fireEvent.keyDown(textarea, { key: 'Enter' });

        expect(onSend)
            .toHaveBeenCalledWith('hello');
        expect(textarea.value)
            .toBe('');
    });

    it('shows the names that match an @ at the start, and puts the chosen one in the draft', () => {
        const textarea = renderComposer({ mentionNames: ['Trade', 'Team', 'Notes'] });

        fireEvent.change(textarea, { target: { value: '@t' } });

        expect(screen.getByRole('button', { name: '@Trade' }))
            .toBeTruthy();
        expect(screen.getByRole('button', { name: '@Team' }))
            .toBeTruthy();
        expect(screen.queryByRole('button', { name: '@Notes' }))
            .toBeNull();

        fireEvent.click(screen.getByRole('button', { name: '@Trade' }));

        expect(textarea.value)
            .toBe('@Trade ');
        expect(screen.queryByRole('button', { name: '@Team' }))
            .toBeNull();
    });

    it('keeps the draft and sends nothing when Shift+Enter is pressed', () => {
        const onSend = vi.fn();
        const textarea = renderComposer({ onSend });

        fireEvent.change(textarea, { target: { value: 'first line' } });
        fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true });

        expect(onSend)
            .not.toHaveBeenCalled();
        expect(textarea.value)
            .toBe('first line');
    });

    it('sends nothing on Enter with a touch keyboard, so only the button sends', () => {
        const touchQuery = { matches: true } as MediaQueryList;

        vi.spyOn(window, 'matchMedia')
            .mockReturnValue(touchQuery);

        const onSend = vi.fn();
        const textarea = renderComposer({ onSend });

        fireEvent.change(textarea, { target: { value: 'first line' } });
        fireEvent.keyDown(textarea, { key: 'Enter' });

        expect(onSend)
            .not.toHaveBeenCalled();
        expect(textarea.getAttribute('enterkeyhint'))
            .toBe('enter');
        vi.restoreAllMocks();
    });

    it('shows a stop button instead of send while a turn runs', () => {
        renderComposer({ isRunning: true });

        expect(screen.getByRole('button', { name: 'Stop' }))
            .toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Send' }))
            .toBeNull();
    });

    it('sends a draft typed while a turn runs, so it is queued', () => {
        const onSend = vi.fn();
        const textarea = renderComposer({ onSend, isRunning: true });

        fireEvent.change(textarea, { target: { value: 'next question' } });

        expect(screen.getByRole('button', { name: 'Send' }))
            .toBeTruthy();

        fireEvent.keyDown(textarea, { key: 'Enter' });

        expect(onSend)
            .toHaveBeenCalledWith('next question');
    });

    it('lists the attached files as thumbnails and marks the ones still uploading', () => {
        renderComposer({
            attachments: [
                { id: '1', name: 'notes.txt', status: 'uploading' },
                { id: '2', name: 'photo.png', status: 'ready', previewUrl: '/api/bots/b/uploads/2' },
            ],
        });

        expect(screen.getByRole('status', { name: 'Uploading notes.txt' }))
            .toBeTruthy();
        expect(screen.getByRole('img', { name: 'photo.png' })
            .getAttribute('src'))
            .toBe('/api/bots/b/uploads/2');
        expect(screen.queryByRole('button', { name: 'Remove notes.txt' }))
            .toBeNull();
    });

    it('does not send while a file is still uploading', () => {
        const onSend = vi.fn();
        const textarea = renderComposer({ onSend, isUploading: true });

        fireEvent.change(textarea, { target: { value: 'read this' } });
        fireEvent.keyDown(textarea, { key: 'Enter' });

        expect(onSend)
            .not.toHaveBeenCalled();
        const sendButton = screen.getByRole('button', { name: 'Send' });

        expect(sendButton.hasAttribute('disabled'))
            .toBe(true);
    });

    it('lets the person send a ready attachment with no text and keeps Send disabled while uploading', () => {
        const onSend = vi.fn();
        const { rerender } = render(
            <Composer
                botName="CloudBot"
                isRunning={false}
                isUploading
                attachments={[{ id: '1', name: 'clip.mp4', status: 'uploading' }]}
                onSend={onSend}
                onStop={vi.fn()}
                onAttach={vi.fn()}
                onRemoveAttachment={vi.fn()}
            />,
        );

        const disabledSend = screen.getByRole('button', { name: 'Send' });

        expect(disabledSend.hasAttribute('disabled'))
            .toBe(true);
        fireEvent.click(disabledSend);
        expect(onSend)
            .not.toHaveBeenCalled();

        rerender(
            <Composer
                botName="CloudBot"
                isRunning
                isUploading={false}
                attachments={[{ id: '1', name: 'clip.mp4', status: 'ready' }]}
                onSend={onSend}
                onStop={vi.fn()}
                onAttach={vi.fn()}
                onRemoveAttachment={vi.fn()}
            />,
        );

        expect(screen.queryByRole('button', { name: 'Stop' }))
            .toBeNull();
        const sendButton = screen.getByRole('button', { name: 'Send' });

        expect(sendButton.hasAttribute('disabled'))
            .toBe(false);
        fireEvent.click(sendButton);
        expect(onSend)
            .toHaveBeenCalledWith('');
    });

    it('keeps the attach button on while a turn runs', () => {
        renderComposer({ isRunning: true });

        const attachButton = screen.getByRole('button', { name: 'Attach files' });

        expect(attachButton.hasAttribute('disabled'))
            .toBe(false);
    });

    it('uses the file picker with the correct photo and video filters', () => {
        const view = render(
            <Composer
                botName="CloudBot"
                isRunning={false}
                isUploading={false}
                attachments={[]}
                onSend={vi.fn()}
                onStop={vi.fn()}
                onAttach={vi.fn()}
                onRemoveAttachment={vi.fn()}
            />,
        );
        const fileInput = view.container.querySelector<HTMLInputElement>('.composer-file-input');

        if (fileInput === null) {
            throw new Error('The file picker is missing');
        }

        fireEvent.click(screen.getByRole('button', { name: 'Attach files' }));
        fireEvent.click(screen.getByRole('button', { name: 'Take photo' }));

        expect(fileInput.getAttribute('accept'))
            .toBe('image/*');
        expect(fileInput.getAttribute('capture'))
            .toBe('environment');

        fireEvent.click(screen.getByRole('button', { name: 'Attach files' }));
        fireEvent.click(screen.getByRole('button', { name: 'Photo or video' }));

        expect(fileInput.getAttribute('accept'))
            .toBe('image/*,video/*');
        expect(fileInput.hasAttribute('capture'))
            .toBe(false);

        fireEvent.click(screen.getByRole('button', { name: 'Attach files' }));
        fireEvent.click(screen.getByRole('button', { name: 'Choose file' }));

        expect(fileInput.hasAttribute('accept'))
            .toBe(false);
        expect(fileInput.hasAttribute('capture'))
            .toBe(false);
    });

    it('removes a ready file through its remove button', () => {
        const onRemoveAttachment = vi.fn();

        renderComposer({
            attachments: [{ id: 'server-1', name: 'notes.txt', status: 'ready' }],
            onRemoveAttachment,
        });
        fireEvent.click(screen.getByRole('button', { name: 'Remove notes.txt' }));

        expect(onRemoveAttachment)
            .toHaveBeenCalledWith('server-1');
    });

    it('says why instead of disabling the waveform button when the browser has no voice input', () => {
        renderComposer();

        const voiceButton = screen.getByRole('button', { name: 'Voice input' });

        expect(voiceButton.hasAttribute('disabled'))
            .toBe(false);

        fireEvent.click(voiceButton);

        expect(screen.getByRole('status').textContent)
            .toMatch(/cannot record voice|secure connection/);
    });

    it('starts voice input from the waveform button when the draft is empty', () => {
        class HearingRecognition {
            lang = '';
            continuous = false;
            interimResults = false;
            onresult: ((event: { readonly results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null = null;
            onerror: ((event: { readonly error: string }) => void) | null = null;
            onend: (() => void) | null = null;
            start = vi.fn();

            stop(): void {
                this.onend?.();
            }

            abort(): void {
                this.onend?.();
            }
        }

        const instances: HearingRecognition[] = [];

        vi.stubGlobal('SpeechRecognition', class extends HearingRecognition {
            constructor() {
                super();
                instances.push(this);
            }
        });

        try {
            renderComposer();
            const waveformButton = screen.getByRole('button', { name: 'Voice input' });

            fireEvent.click(waveformButton);

            expect(waveformButton.getAttribute('aria-pressed'))
                .toBe('true');
            expect(instances[0]?.start)
                .toHaveBeenCalledTimes(1);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('puts the spoken words after the typed text, and shows the press state of the mic', () => {
        class HearingRecognition {
            lang = '';
            continuous = false;
            interimResults = false;
            onresult: ((event: { readonly results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null = null;
            onerror: ((event: { readonly error: string }) => void) | null = null;
            onend: (() => void) | null = null;

            start(): void {
                // The fake hears words only when the test says so.
            }

            stop(): void {
                this.onend?.();
            }

            abort(): void {
                this.onend?.();
            }

            hear(transcript: string): void {
                this.onresult?.({ results: [[{ transcript }]] });
            }
        }

        const instances: HearingRecognition[] = [];

        vi.stubGlobal('SpeechRecognition', class extends HearingRecognition {
            constructor() {
                super();
                instances.push(this);
            }
        });

        try {
            const textarea = renderComposer();

            fireEvent.change(textarea, { target: { value: 'Hello' } });
            fireEvent.click(screen.getByRole('button', { name: 'Voice input' }));

            expect(screen.getByRole('button', { name: 'Voice input' })
                .getAttribute('aria-pressed'))
                .toBe('true');

            const recognition = instances[0];

            act(() => {
                recognition?.hear('book a table');
            });

            expect(textarea.value)
                .toBe('Hello book a table');

            fireEvent.click(screen.getByRole('button', { name: 'Voice input' }));

            expect(screen.getByRole('button', { name: 'Voice input' })
                .getAttribute('aria-pressed'))
                .toBe('false');
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe('Composer message history', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        cleanup();
        vi.useRealTimers();
    });

    // Presses an arrow. The optional caret stands for the browser moving the caret to another line.
    function pressArrow(textarea: HTMLTextAreaElement, key: 'ArrowUp' | 'ArrowDown', caretAfterBrowser?: number): void {
        fireEvent.keyDown(textarea, { key });

        if (caretAfterBrowser !== undefined) {
            textarea.setSelectionRange(caretAfterBrowser, caretAfterBrowser);
        }

        act(() => {
            vi.runAllTimers();
        });
    }

    function typeText(textarea: HTMLTextAreaElement, text: string, caret: number): void {
        fireEvent.change(textarea, { target: { value: text } });
        textarea.setSelectionRange(caret, caret);
    }

    it('brings back the sent messages with arrow up, one press each, newest first', () => {
        const textarea = renderComposer({ sentHistory: ['first', 'second', 'third'] });

        pressArrow(textarea, 'ArrowUp');

        expect(textarea.value)
            .toBe('third');

        pressArrow(textarea, 'ArrowUp');
        pressArrow(textarea, 'ArrowUp');
        pressArrow(textarea, 'ArrowUp');

        expect(textarea.value)
            .toBe('first');
    });

    it('moves up a line, then to the start of the text, and only then to the older message', () => {
        const textarea = renderComposer({ sentHistory: ['old'] });

        typeText(textarea, 'line one\nline two', 13);
        pressArrow(textarea, 'ArrowUp', 4);

        expect(textarea.value)
            .toBe('line one\nline two');

        pressArrow(textarea, 'ArrowUp');

        expect(textarea.value)
            .toBe('line one\nline two');
        expect(textarea.selectionStart)
            .toBe(0);

        pressArrow(textarea, 'ArrowUp');

        expect(textarea.value)
            .toBe('old');
    });

    it('moves down a line, then to the end of the text, and only then to the newer message', () => {
        const textarea = renderComposer({ sentHistory: ['first\nsecond line', 'newest'] });

        pressArrow(textarea, 'ArrowUp');
        pressArrow(textarea, 'ArrowUp');

        expect(textarea.value)
            .toBe('first\nsecond line');
        expect(textarea.selectionStart)
            .toBe(0);

        pressArrow(textarea, 'ArrowDown', 6);
        pressArrow(textarea, 'ArrowDown');

        expect(textarea.value)
            .toBe('first\nsecond line');
        expect(textarea.selectionStart)
            .toBe(textarea.value.length);

        pressArrow(textarea, 'ArrowDown');

        expect(textarea.value)
            .toBe('newest');
    });

    it('goes forward with arrow down, one press each, and returns the text that was being typed', () => {
        const textarea = renderComposer({ sentHistory: ['first', 'second'] });

        typeText(textarea, 'half written', 0);
        pressArrow(textarea, 'ArrowUp');
        pressArrow(textarea, 'ArrowUp');

        expect(textarea.value)
            .toBe('first');

        pressArrow(textarea, 'ArrowDown');

        expect(textarea.value)
            .toBe('second');

        pressArrow(textarea, 'ArrowDown');

        expect(textarea.value)
            .toBe('half written');
        expect(textarea.selectionStart)
            .toBe(textarea.value.length);
    });

    it('walks with one press also where the browser jumps the caret across a one line message', () => {
        const textarea = renderComposer({ sentHistory: ['older', 'newer'] });

        pressArrow(textarea, 'ArrowUp');
        pressArrow(textarea, 'ArrowUp');

        expect(textarea.value)
            .toBe('older');

        pressArrow(textarea, 'ArrowDown', textarea.value.length);

        expect(textarea.value)
            .toBe('newer');

        pressArrow(textarea, 'ArrowUp', 0);

        expect(textarea.value)
            .toBe('older');
    });

    it('goes to the edge first when the caret is in the middle of a message from the history', () => {
        const textarea = renderComposer({ sentHistory: ['older', 'newer'] });

        pressArrow(textarea, 'ArrowUp');
        textarea.setSelectionRange(2, 2);
        pressArrow(textarea, 'ArrowUp');

        expect(textarea.value)
            .toBe('newer');
        expect(textarea.selectionStart)
            .toBe(0);
    });

    it('leaves the text alone without history and outside the history', () => {
        const textarea = renderComposer();

        typeText(textarea, 'typed', 0);
        pressArrow(textarea, 'ArrowUp');
        textarea.setSelectionRange(5, 5);
        pressArrow(textarea, 'ArrowDown');

        expect(textarea.value)
            .toBe('typed');
    });

    it('stops the walk when the person types, and sends what is in the box', () => {
        const onSend = vi.fn();
        const textarea = renderComposer({ onSend, sentHistory: ['one', 'two'] });

        pressArrow(textarea, 'ArrowUp');
        typeText(textarea, 'two edited', 10);
        pressArrow(textarea, 'ArrowDown');

        expect(textarea.value)
            .toBe('two edited');

        fireEvent.keyDown(textarea, { key: 'Enter' });

        expect(onSend)
            .toHaveBeenCalledWith('two edited');
    });

    it('leaves a selection to the browser', () => {
        const textarea = renderComposer({ sentHistory: ['old'] });

        fireEvent.change(textarea, { target: { value: 'typed' } });
        textarea.setSelectionRange(0, 5);
        pressArrow(textarea, 'ArrowUp');

        expect(textarea.value)
            .toBe('typed');
    });

    it('ignores the arrows with a modifier key', () => {
        const textarea = renderComposer({ sentHistory: ['old'] });

        fireEvent.keyDown(textarea, { key: 'ArrowUp', shiftKey: true });
        act(() => {
            vi.runAllTimers();
        });

        expect(textarea.value)
            .toBe('');
    });
});

interface RecordingRecognition {
    aborted: boolean;
    onresult: ((event: { readonly results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
    onend: (() => void) | null;
    hear: (transcript: string) => void;
}

// A fake recognizer that records whether it was aborted, and hears words only when the test says so.
function stubRecognition(): RecordingRecognition[] {
    const instances: RecordingRecognition[] = [];

    class FakeRecognition {
        lang = '';
        continuous = false;
        interimResults = false;
        aborted = false;
        onresult: RecordingRecognition['onresult'] = null;
        onerror: ((event: { readonly error: string }) => void) | null = null;
        onend: (() => void) | null = null;

        constructor() {
            instances.push(this);
        }

        start(): void {
            // Nothing is heard until the test calls hear.
        }

        stop(): void {
            this.onend?.();
        }

        abort(): void {
            this.aborted = true;
            this.onend?.();
        }

        hear(transcript: string): void {
            this.onresult?.({ results: [[{ transcript }]] });
        }
    }

    vi.stubGlobal('SpeechRecognition', FakeRecognition);

    return instances;
}

function composerElement(botName: string, onSend: (text: string) => void, isRunning = false, onStop = vi.fn()): ReactElement {
    return (
        <Composer
            botName={botName}
            isRunning={isRunning}
            isUploading={false}
            attachments={[]}
            onSend={onSend}
            onStop={onStop}
            onAttach={vi.fn()}
            onRemoveAttachment={vi.fn()}
        />
    );
}

describe('Composer voice input while listening', () => {
    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });

    it('sending ends listening, and words heard afterwards never reach the draft', () => {
        const instances = stubRecognition();
        const onSend = vi.fn();

        render(composerElement('CloudBot', onSend));

        const textarea = screen.getByPlaceholderText<HTMLTextAreaElement>('Ask CloudBot...');

        fireEvent.change(textarea, { target: { value: 'Hello' } });
        fireEvent.click(screen.getByRole('button', { name: 'Voice input' }));
        act(() => {
            instances[0]?.hear('book a table');
        });
        fireEvent.click(screen.getByRole('button', { name: 'Send' }));
        act(() => {
            instances[0]?.hear('late words');
        });

        expect(onSend)
            .toHaveBeenCalledWith('Hello book a table');
        expect(instances[0]?.aborted)
            .toBe(true);
        expect(textarea.value)
            .toBe('');
        expect(screen.getByRole('button', { name: 'Voice input' })
            .getAttribute('aria-pressed'))
            .toBe('false');
    });

    it('typing while listening stops listening first, and later words do not replace the typed text', () => {
        const instances = stubRecognition();

        render(composerElement('CloudBot', vi.fn()));

        const textarea = screen.getByPlaceholderText<HTMLTextAreaElement>('Ask CloudBot...');

        fireEvent.click(screen.getByRole('button', { name: 'Voice input' }));
        fireEvent.change(textarea, { target: { value: 'Typed' } });

        expect(instances[0]?.aborted)
            .toBe(true);
        expect(screen.getByRole('button', { name: 'Voice input' })
            .getAttribute('aria-pressed'))
            .toBe('false');

        act(() => {
            instances[0]?.hear('spoken');
        });

        expect(textarea.value)
            .toBe('Typed');
    });

    it('stops voice input before stopping a turn that started while listening', () => {
        const instances = stubRecognition();
        const onStop = vi.fn();
        const view = render(composerElement('CloudBot', vi.fn(), false, onStop));

        fireEvent.click(screen.getByRole('button', { name: 'Voice input' }));
        view.rerender(composerElement('CloudBot', vi.fn(), true, onStop));
        fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
        act(() => {
            instances[0]?.hear('late words');
        });

        expect(onStop)
            .toHaveBeenCalledTimes(1);
        expect(instances[0]?.aborted)
            .toBe(true);
        expect(screen.getByPlaceholderText<HTMLTextAreaElement>('Ask CloudBot...').value)
            .toBe('');
    });

    it('an empty transcript leaves the draft as it is', () => {
        const instances = stubRecognition();

        render(composerElement('CloudBot', vi.fn()));

        const textarea = screen.getByPlaceholderText<HTMLTextAreaElement>('Ask CloudBot...');

        fireEvent.change(textarea, { target: { value: 'Hi' } });
        fireEvent.click(screen.getByRole('button', { name: 'Voice input' }));
        act(() => {
            instances[0]?.hear('   ');
        });

        expect(textarea.value)
            .toBe('Hi');
    });

    it('changing the bot stops listening', () => {
        const instances = stubRecognition();
        const view = render(composerElement('Ana', vi.fn()));

        fireEvent.click(screen.getByRole('button', { name: 'Voice input' }));
        view.rerender(composerElement('Ben', vi.fn()));

        expect(instances[0]?.aborted)
            .toBe(true);
    });

    it('keeps the status line in the page, and changes only its text', () => {
        stubRecognition();

        render(composerElement('CloudBot', vi.fn()));

        const status = screen.getByRole('status');

        expect(status.textContent)
            .toBe('');

        fireEvent.click(screen.getByRole('button', { name: 'Voice input' }));

        expect(screen.getByRole('status'))
            .toBe(status);
        expect(status.textContent)
            .toBe('Listening. Speak now.');
    });
});

describe('Composer persisted drafts', () => {
    afterEach(() => {
        cleanup();
        window.localStorage.clear();
    });

    it('keeps separate drafts per chat and thread, restores after reload, and clears once sent', () => {
        const onSend = vi.fn();
        const renderDraftComposer = (botName: string, draftKey: string): ReactElement => (
            <Composer
                botName={botName}
                draftKey={draftKey}
                isRunning={false}
                isUploading={false}
                attachments={[]}
                onSend={onSend}
                onStop={vi.fn()}
                onAttach={vi.fn()}
                onRemoveAttachment={vi.fn()}
            />
        );
        const view = render(renderDraftComposer('Ana', 'bot-1'));

        fireEvent.change(screen.getByPlaceholderText('Ask Ana...'), { target: { value: 'Main chat note' } });

        // Switching to a thread gives it its own clean draft.
        view.rerender(renderDraftComposer('Ana', 'thread-1'));
        expect(screen.getByPlaceholderText<HTMLTextAreaElement>('Ask Ana...').value)
            .toBe('');

        fireEvent.change(screen.getByPlaceholderText('Ask Ana...'), { target: { value: 'Thread follow-up' } });

        // Returning to the main chat restores its draft.
        view.rerender(renderDraftComposer('Ana', 'bot-1'));
        expect(screen.getByPlaceholderText<HTMLTextAreaElement>('Ask Ana...').value)
            .toBe('Main chat note');

        // Leaving the chat or reloading the app restores the saved draft.
        view.unmount();
        render(renderDraftComposer('Ana', 'bot-1'));
        expect(screen.getByPlaceholderText<HTMLTextAreaElement>('Ask Ana...').value)
            .toBe('Main chat note');

        // Sending clears the saved draft permanently.
        fireEvent.click(screen.getByRole('button', { name: 'Send' }));
        expect(onSend)
            .toHaveBeenCalledWith('Main chat note');
        expect(screen.getByPlaceholderText<HTMLTextAreaElement>('Ask Ana...').value)
            .toBe('');

        cleanup();
        render(renderDraftComposer('Ana', 'bot-1'));
        expect(screen.getByPlaceholderText<HTMLTextAreaElement>('Ask Ana...').value)
            .toBe('');

        // The thread's unsent draft is still intact.
        cleanup();
        render(renderDraftComposer('Ana', 'thread-1'));
        expect(screen.getByPlaceholderText<HTMLTextAreaElement>('Ask Ana...').value)
            .toBe('Thread follow-up');
    });
});

describe('Composer clipboard file paste', () => {
    afterEach(() => {
        cleanup();
    });

    it('attaches files pasted from clipboardData.files and prevents dumping their filename into the text box', () => {
        const onAttach = vi.fn<(files: File[]) => void>();
        const textarea = renderComposer({ onAttach });
        const pdf = new File(['%PDF-1.4'], 'report.pdf', { type: 'application/pdf' });
        const pasteEvent = new Event('paste', { bubbles: true, cancelable: true });

        Object.defineProperty(pasteEvent, 'clipboardData', {
            value: { files: [pdf], items: [] },
        });

        const wasNotCancelled = textarea.dispatchEvent(pasteEvent);

        expect(wasNotCancelled)
            .toBe(false);
        expect(onAttach)
            .toHaveBeenCalledTimes(1);
        expect(onAttach.mock.calls[0]?.[0].map(file => file.name))
            .toEqual(['report.pdf']);
    });

    it('attaches unnamed pasted images from clipboardData.items with a default image filename', () => {
        const onAttach = vi.fn<(files: File[]) => void>();
        const textarea = renderComposer({ onAttach });
        const unnamedPng = new File(['png-bytes'], '', { type: 'image/png' });
        const pasteEvent = new Event('paste', { bubbles: true, cancelable: true });

        Object.defineProperty(pasteEvent, 'clipboardData', {
            value: {
                files: [],
                items: [{ kind: 'file', getAsFile: () => unnamedPng }],
            },
        });

        textarea.dispatchEvent(pasteEvent);

        expect(onAttach)
            .toHaveBeenCalledTimes(1);
        expect(onAttach.mock.calls[0]?.[0][0]?.name)
            .toBe('pasted-image.png');
    });

    it('leaves plain text paste alone and ignores pasted files when attaching is off', () => {
        const onAttach = vi.fn();
        const textarea = renderComposer({ onAttach, canAttach: false });
        const image = new File(['bytes'], 'pic.png', { type: 'image/png' });
        const filePaste = new Event('paste', { bubbles: true, cancelable: true });

        Object.defineProperty(filePaste, 'clipboardData', {
            value: { files: [image], items: [] },
        });
        expect(textarea.dispatchEvent(filePaste))
            .toBe(true);
        expect(onAttach)
            .not.toHaveBeenCalled();

        cleanup();
        const attachable = renderComposer({ onAttach, canAttach: true });
        const textPaste = new Event('paste', { bubbles: true, cancelable: true });

        Object.defineProperty(textPaste, 'clipboardData', {
            value: { files: [], items: [{ kind: 'string', getAsFile: () => null }] },
        });
        expect(attachable.dispatchEvent(textPaste))
            .toBe(true);
        expect(onAttach)
            .not.toHaveBeenCalled();
    });

    it('attaches files pasted on the window outside other inputs', () => {
        const onAttach = vi.fn<(files: File[]) => void>();

        renderComposer({ onAttach });

        const doc = new File(['hello'], 'notes.txt', { type: 'text/plain' });
        const windowPaste = new Event('paste', { bubbles: true, cancelable: true });

        Object.defineProperty(windowPaste, 'clipboardData', {
            value: { files: [doc], items: [] },
        });

        window.dispatchEvent(windowPaste);

        expect(onAttach)
            .toHaveBeenCalledTimes(1);
        expect(onAttach.mock.calls[0]?.[0][0]?.name)
            .toBe('notes.txt');
    });

    it('does not hijack window paste while a native open dialog modal is visible', () => {
        const onAttach = vi.fn<(files: File[]) => void>();
        const dialog = document.createElement('dialog');

        dialog.setAttribute('open', '');
        document.body.append(dialog);
        try {
            renderComposer({ onAttach });
            const doc = new File(['hello'], 'notes.txt', { type: 'text/plain' });
            const windowPaste = new Event('paste', { bubbles: true, cancelable: true });

            Object.defineProperty(windowPaste, 'clipboardData', {
                value: { files: [doc], items: [] },
            });
            window.dispatchEvent(windowPaste);
            expect(onAttach)
                .not.toHaveBeenCalled();
        } finally {
            dialog.remove();
        }
    });
});
