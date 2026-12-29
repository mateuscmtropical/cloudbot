import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, ClipboardEvent as ReactClipboardEvent, KeyboardEvent, ReactElement, SyntheticEvent } from 'react';

import type { SlashCommandSummary } from '../../shared/providerTypes.ts';
import { clearComposerDraft, loadComposerDraft, saveComposerDraft } from '../composerDrafts.ts';
import { stepBack, stepForward } from '../sentHistory.ts';
import { findCommandMatches, findSlashQuery, hasSlashWord, insertCommand, splitCommandText } from '../slashCommands.ts';
import type { SlashQuery } from '../slashCommands.ts';
import { joinVoiceText, useVoiceInput } from '../voiceInput.ts';
import { AttachmentTray } from './AttachmentTray.tsx';
import { ComposerHighlight } from './ComposerHighlight.tsx';
import { PillField } from './PillField.tsx';
import { PopoverMenu, PopoverMenuItem } from './PopoverMenu.tsx';
import { CameraIcon, FolderIcon, ImageIcon, MicIcon, PhoneIcon, PlusIcon, SendArrowIcon, WaveformIcon } from './icons.tsx';

interface DraftAttachment {
    id: string;
    name: string;
    status: 'uploading' | 'ready';
    // The thumbnail of a ready image. Other files show an icon.
    previewUrl?: string | undefined;
}

interface ComposerProps {
    botName: string;
    // Storage key for unsent text (chat id, thread id or channel id). Omitted when drafts are not persisted.
    draftKey?: string | undefined;
    isRunning: boolean;
    attachments: DraftAttachment[];
    isUploading: boolean;
    onSend: (text: string) => void;
    onStop: () => void;
    onAttach: (files: File[]) => void;
    onRemoveAttachment: (attachmentId: string) => void;
    // What the person sent in this chat, oldest first. The arrow keys bring it back into the message box.
    sentHistory?: string[] | undefined;
    // Reports whether the draft has text, so the bot's mascot can look at the message box.
    onTypingChange?: ((isTyping: boolean) => void) | undefined;
    // False hides the button that attaches files.
    canAttach?: boolean;
    // The names a message can start with, as @name. Typing @ shows the ones that match.
    mentionNames?: string[] | undefined;
    // Reads the skills and commands the person can write as /name. It is read again each time the person starts the first one.
    loadCommands?: (() => Promise<SlashCommandSummary[]>) | undefined;
    // Starts or focuses a live voice call with this bot. Omitted where voice calls are not offered.
    onStartVoiceCall?: (() => void) | undefined;
    isVoiceCallActive?: boolean | undefined;
}

const NO_HISTORY: string[] = [];
const NO_NAMES: string[] = [];
const NO_COMMANDS: SlashCommandSummary[] = [];
const MAX_MENTIONS_SHOWN = 6;

// The names that match what follows an @ at the start of the draft. Nothing once the draft goes past a name.
function findMentionMatches(draft: string, names: string[]): string[] {
    if (!draft.startsWith('@')) {
        return [];
    }

    const typed = draft
        .slice(1)
        .toLowerCase();

    return names
        .filter(name => name.toLowerCase()
            .startsWith(typed))
        .slice(0, MAX_MENTIONS_SHOWN);
}
// A phone or tablet keyboard. There Enter adds a line and only the send button sends.
const TOUCH_KEYBOARD_QUERY = '(pointer: coarse)';

const MIME_EXTENSION_MAP: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'application/pdf': 'pdf',
    'text/plain': 'txt',
};

function normalizePastedFile(file: File): File {
    if (file.name.trim() !== '') {
        return file;
    }

    const extension = MIME_EXTENSION_MAP[file.type];
    const baseName = file.type.startsWith('image/') ? 'pasted-image' : 'pasted-file';
    const fileName = extension === undefined ? baseName : `${baseName}.${extension}`;

    return new File([file], fileName, { type: file.type, lastModified: file.lastModified });
}

function extractClipboardFiles(clipboardData: DataTransfer | null): File[] {
    if (clipboardData === null) {
        return [];
    }

    const directFiles = Array.from(clipboardData.files);

    if (directFiles.length > 0) {
        return directFiles.map(normalizePastedFile);
    }

    const items = Array.from(clipboardData.items);

    return items
        .filter(item => item.kind === 'file')
        .map(item => item.getAsFile())
        .filter((file): file is File => file !== null)
        .map(normalizePastedFile);
}

function isOtherEditableTarget(target: EventTarget | null, composerInput: HTMLTextAreaElement | null): boolean {
    if (!(target instanceof HTMLElement) || target === composerInput) {
        return false;
    }

    const tagName = target.tagName;

    return tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT' || target.isContentEditable;
}

function readIsTouchKeyboard(): boolean {
    return typeof window.matchMedia === 'function' && window.matchMedia(TOUCH_KEYBOARD_QUERY).matches;
}

function Composer({ botName, draftKey, isRunning, attachments, isUploading, onSend, onStop, onAttach, onRemoveAttachment, onTypingChange, sentHistory = NO_HISTORY, canAttach = true, mentionNames = NO_NAMES, loadCommands, onStartVoiceCall, isVoiceCallActive = false }: ComposerProps): ReactElement {
    const [draft, setDraft] = useState(() => loadComposerDraft(draftKey));
    const [loadedDraftKey, setLoadedDraftKey] = useState(draftKey);
    const [isTouchKeyboard] = useState(readIsTouchKeyboard);
    // The message the arrow keys show, counted in sentHistory. Undefined while the person types their own text.
    const [historyIndex, setHistoryIndex] = useState<number | undefined>(undefined);
    // The text that was in the box before the arrow keys started, so arrow down can bring it back.
    const draftBeforeHistoryRef = useRef('');
    const nextCaretRef = useRef<'start' | 'end' | number | undefined>(undefined);
    const activeHistoryIndex = historyIndex !== undefined && historyIndex < sentHistory.length ? historyIndex : undefined;
    const fileInputRef = useRef<HTMLInputElement>(null);
    const textAreaRef = useRef<HTMLTextAreaElement>(null);
    // The text typed before the mic was pressed. Spoken words are added after it, and the owner edits all of it before sending.
    const draftBeforeVoiceRef = useRef('');
    const updateDraft = (nextDraft: string): void => {
        setDraft(nextDraft);
        saveComposerDraft(draftKey, nextDraft);
    };
    const voice = useVoiceInput({
        language: navigator.language,
        onStart: () => {
            draftBeforeVoiceRef.current = draft;
        },
        onTranscript: (transcript) => {
            // An empty result changes nothing, so the draft keeps what the owner typed.
            if (transcript.trim() === '') {
                return;
            }

            const nextDraft = joinVoiceText(draftBeforeVoiceRef.current, transcript);

            updateDraft(nextDraft);
            onTypingChange?.(nextDraft.trim().length > 0);
        },
    });
    const stopListening = voice.stopListening;

    // Another bot's chat or thread must not receive the words of this one, so listening ends when the target changes.
    useEffect(() => {
        return () => {
            stopListening();
        };
    }, [botName, draftKey, stopListening]);

    const [commands, setCommands] = useState(NO_COMMANDS);
    const [commandIndex, setCommandIndex] = useState(0);
    // The / word under the caret, set while the person types. It counts only for the text it was read from.
    const [slashQuery, setSlashQuery] = useState<SlashQuery | undefined>(undefined);
    // Where the word sits whose list Escape closed. Another word opens the list again.
    const [closedListStart, setClosedListStart] = useState<number | undefined>(undefined);

    if (loadedDraftKey !== draftKey) {
        const restoredDraft = loadComposerDraft(draftKey);

        setLoadedDraftKey(draftKey);
        setDraft(restoredDraft);
        setHistoryIndex(undefined);
        setSlashQuery(undefined);
        setClosedListStart(undefined);
    }

    useEffect(() => {
        onTypingChange?.(draft.trim().length > 0);
    }, [draftKey, draft, onTypingChange]);
    const commandOptionRef = useRef<HTMLButtonElement>(null);
    const commandListId = useId();
    const namesCommand = hasSlashWord(draft);

    useEffect(() => {
        if (!namesCommand || loadCommands === undefined) {
            return;
        }

        let isCurrent = true;

        loadCommands()
            .then((loaded) => {
                if (isCurrent) {
                    setCommands(loaded);
                }
            })
            .catch(() => undefined);

        return () => {
            isCurrent = false;
            setCommands(NO_COMMANDS);
        };
    }, [namesCommand, loadCommands]);

    // A file dropped anywhere on the page goes to this chat, like the attach button. The page always takes the drop, so the
    // browser never opens the file in place of the app. While attaching is off, the drop does nothing.
    const canDrop = canAttach;
    // True while files are dragged over the page, so the drop target shows. It says whether the drop will be accepted.
    const [isDraggingFiles, setIsDraggingFiles] = useState(false);
    // Moving between elements fires leave and enter, so the drag counts how many it has entered. A ref keeps the count when
    // the page renders again and the listeners below are set up anew.
    const enteredCountRef = useRef(0);

    useEffect(() => {
        const hasFiles = (event: DragEvent): boolean => event.dataTransfer?.types.includes('Files') === true;
        const takeEnter = (event: DragEvent): void => {
            if (hasFiles(event)) {
                enteredCountRef.current += 1;
                setIsDraggingFiles(true);
            }
        };
        const takeLeave = (event: DragEvent): void => {
            if (hasFiles(event)) {
                enteredCountRef.current = Math.max(0, enteredCountRef.current - 1);
                setIsDraggingFiles(enteredCountRef.current > 0);
            }
        };
        // The browser sends no pointer move during a drag, so a move or a blur means the drag is over, even when no leave came.
        const endDrag = (): void => {
            if (enteredCountRef.current === 0) {
                return;
            }

            enteredCountRef.current = 0;
            setIsDraggingFiles(false);
        };
        const takeDrag = (event: DragEvent): void => {
            if (event.dataTransfer?.types.includes('Files') === true) {
                event.preventDefault();
                event.dataTransfer.dropEffect = canDrop ? 'copy' : 'none';
            }
        };
        const takeDrop = (event: DragEvent): void => {
            endDrag();

            const droppedFiles = Array.from(event.dataTransfer?.files ?? []);

            if (droppedFiles.length === 0) {
                return;
            }

            event.preventDefault();

            if (canDrop) {
                onAttach(droppedFiles);
            }
        };

        window.addEventListener('dragenter', takeEnter);
        window.addEventListener('dragleave', takeLeave);
        window.addEventListener('dragover', takeDrag);
        window.addEventListener('drop', takeDrop);
        window.addEventListener('pointermove', endDrag);
        window.addEventListener('blur', endDrag);

        return () => {
            window.removeEventListener('dragenter', takeEnter);
            window.removeEventListener('dragleave', takeLeave);
            window.removeEventListener('dragover', takeDrag);
            window.removeEventListener('drop', takeDrop);
            window.removeEventListener('pointermove', endDrag);
            window.removeEventListener('blur', endDrag);
        };
    }, [canDrop, onAttach]);

    // Pasting a copied file or screenshot attaches it even when focus sits outside the message box.
    useEffect(() => {
        if (!canAttach) {
            return undefined;
        }

        const takeWindowPaste = (event: ClipboardEvent): void => {
            if (event.target === textAreaRef.current || isOtherEditableTarget(event.target, textAreaRef.current)) {
                return;
            }

            if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]') !== null) {
                return;
            }

            const pastedFiles = extractClipboardFiles(event.clipboardData);

            if (pastedFiles.length === 0) {
                return;
            }

            event.preventDefault();
            onAttach(pastedFiles);
        };

        window.addEventListener('paste', takeWindowPaste);

        return () => {
            window.removeEventListener('paste', takeWindowPaste);
        };
    }, [canAttach, onAttach]);

    const trimmedDraft = draft.trim();
    const hasReadyAttachment = attachments.some(attachment => attachment.status === 'ready');
    const hasPendingAttachment = hasReadyAttachment || isUploading;
    const hasMessageContent = trimmedDraft.length > 0 || hasPendingAttachment;
    // Send waits for uploads in flight, so their files reach this message and not the next one.
    const canSend = (trimmedDraft.length > 0 || hasReadyAttachment) && !isUploading;
    // A message can be sent during a turn. Stop shows only while the draft and attachment tray are empty.
    const showStop = isRunning && !hasMessageContent;
    const mentionMatches = findMentionMatches(draft, mentionNames);
    // A sent command that the arrow keys brought back opens no list, so the keys keep walking the history.
    const openQuery = activeHistoryIndex === undefined && slashQuery?.text === draft && slashQuery.start !== closedListStart ? slashQuery : undefined;
    const commandMatches = openQuery === undefined ? NO_COMMANDS : findCommandMatches(openQuery.typed, commands);
    const activeCommand = commandMatches[Math.min(commandIndex, commandMatches.length - 1)];
    const textParts = useMemo(() => splitCommandText(draft, commands), [draft, commands]);
    const hasCommands = textParts.some(part => part.isCommand);

    useEffect(() => {
        commandOptionRef.current?.scrollIntoView({ block: 'nearest' });
    }, [activeCommand]);

    useLayoutEffect(() => {
        const textArea = textAreaRef.current;

        if (textArea === null) {
            return;
        }

        textArea.style.height = 'auto';
        const nextHeight = Math.min(textArea.scrollHeight, 120);

        textArea.style.height = `${nextHeight.toString()}px`;
    }, [draft]);

    // Puts the caret where a picked entry or a walk through the history asked, once the text is in the box.
    useLayoutEffect(() => {
        const textArea = textAreaRef.current;
        const nextCaret = nextCaretRef.current;

        if (textArea === null || nextCaret === undefined) {
            return;
        }

        nextCaretRef.current = undefined;

        if (typeof nextCaret === 'number') {
            textArea.setSelectionRange(nextCaret, nextCaret);

            return;
        }

        const caret = nextCaret === 'start' ? 0 : textArea.value.length;

        textArea.setSelectionRange(caret, caret);
        textArea.scrollTop = nextCaret === 'start' ? 0 : textArea.scrollHeight;
    });

    function sendDraft(): void {
        if (!canSend) {
            return;
        }

        // Listening ends first, and the text before the mic is forgotten, so words still being heard cannot come back.
        stopListening();
        draftBeforeVoiceRef.current = '';
        onSend(trimmedDraft);
        setDraft('');
        clearComposerDraft(draftKey);
        setHistoryIndex(undefined);
        onTypingChange?.(false);
    }

    function chooseMention(name: string): void {
        nextCaretRef.current = 'end';
        showDraft(`@${name} `);
        textAreaRef.current?.focus();
    }

    function chooseCommand(query: SlashQuery, name: string): void {
        const inserted = insertCommand(query, name);

        nextCaretRef.current = inserted.caret;
        showDraft(inserted.text);
        textAreaRef.current?.focus();
    }

    // The list belongs to the word that is being typed, so it closes when the caret leaves that word.
    function handleSelect(event: SyntheticEvent<HTMLTextAreaElement>): void {
        const { selectionStart, selectionEnd } = event.currentTarget;

        setSlashQuery((query) => {
            const isInWord = query !== undefined && selectionStart === selectionEnd && selectionStart > query.start && selectionStart <= query.end;

            return isInWord ? query : undefined;
        });
    }

    // The keys of the open command list. True when the list took the key.
    function handleCommandKey(key: string): boolean {
        if (activeCommand === undefined || openQuery === undefined) {
            return false;
        }

        if (key === 'ArrowUp' || key === 'ArrowDown') {
            const step = key === 'ArrowDown' ? 1 : -1;
            const current = commandMatches.indexOf(activeCommand);

            setCommandIndex((current + step + commandMatches.length) % commandMatches.length);

            return true;
        }

        if (key === 'Enter' || key === 'Tab') {
            chooseCommand(openQuery, activeCommand.name);

            return true;
        }

        if (key === 'Escape') {
            setClosedListStart(openQuery.start);

            return true;
        }

        return false;
    }

    function stopTurn(): void {
        stopListening();
        draftBeforeVoiceRef.current = '';
        onStop();
    }

    function showDraft(nextDraft: string): void {
        stopListening();
        updateDraft(nextDraft);
        onTypingChange?.(nextDraft.trim().length > 0);
    }

    // Arrow up brings back the sent messages, newest first. Arrow down goes forward, and past the newest it returns the text
    // that was in the box. The caret lands where the next press in the same direction walks on.
    function walkHistory(goesBack: boolean): void {
        if (goesBack) {
            const olderIndex = stepBack(sentHistory.length, activeHistoryIndex);

            if (olderIndex === undefined) {
                return;
            }

            if (activeHistoryIndex === undefined) {
                draftBeforeHistoryRef.current = draft;
            }

            nextCaretRef.current = 'start';
            setHistoryIndex(olderIndex);
            showDraft(sentHistory[olderIndex] ?? '');

            return;
        }

        if (activeHistoryIndex === undefined) {
            return;
        }

        const newerIndex = stepForward(sentHistory.length, activeHistoryIndex);

        nextCaretRef.current = 'end';
        setHistoryIndex(newerIndex);
        showDraft(newerIndex === undefined ? draftBeforeHistoryRef.current : (sentHistory[newerIndex] ?? ''));
    }

    // The browser moves the caret between lines, wrapped ones too, and only it knows where a line wraps. So this looks after
    // the browser has acted. A caret that stayed put is on the first line (up) or the last line (down): it goes to the edge
    // of the text first, and a press from the edge walks the history. Some systems jump to the edge by themselves. While
    // walking, a caret that crossed a whole message from edge to edge was on a one line message, so that press walks too.
    function handleArrowKey(goesBack: boolean, field: HTMLTextAreaElement): void {
        const caret = field.selectionStart;

        if (caret !== field.selectionEnd) {
            return;
        }

        setTimeout(() => {
            const edge = goesBack ? 0 : field.value.length;
            const oppositeEdge = goesBack ? field.value.length : 0;
            const isWalking = activeHistoryIndex !== undefined;
            const hasStayed = field.selectionStart === caret && field.selectionEnd === caret;
            const hasCrossedMessage = field.selectionStart === edge && caret === oppositeEdge;

            if (!hasStayed && !(isWalking && hasCrossedMessage)) {
                return;
            }

            if (caret === edge || (isWalking && caret === oppositeEdge)) {
                walkHistory(goesBack);

                return;
            }

            field.setSelectionRange(edge, edge);
        }, 0);
    }

    function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
        const isArrow = event.key === 'ArrowUp' || event.key === 'ArrowDown';
        const hasModifier = event.shiftKey || event.altKey || event.ctrlKey || event.metaKey;

        if (!hasModifier && !event.nativeEvent.isComposing && handleCommandKey(event.key)) {
            event.preventDefault();

            return;
        }

        if (isArrow && !hasModifier && !event.nativeEvent.isComposing) {
            handleArrowKey(event.key === 'ArrowUp', event.currentTarget);

            return;
        }

        // Enter alone sends. Shift+Enter adds a line. Enter during IME composition belongs to the IME.
        // On a touch keyboard Enter always adds a line.
        const isSendKey = event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && !isTouchKeyboard;

        if (!isSendKey) {
            return;
        }

        event.preventDefault();
        sendDraft();
    }

    function handleFilesChosen(event: ChangeEvent<HTMLInputElement>): void {
        const selectedFiles = Array.from(event.target.files ?? []);

        onAttach(selectedFiles);
        event.target.value = '';
    }

    function handlePaste(event: ReactClipboardEvent<HTMLTextAreaElement>): void {
        if (!canAttach) {
            return;
        }

        const pastedFiles = extractClipboardFiles(event.clipboardData);

        if (pastedFiles.length === 0) {
            return;
        }

        event.preventDefault();
        onAttach(pastedFiles);
    }

    function openFilePicker(accept?: string, capture?: string): void {
        const fileInput = fileInputRef.current;

        if (fileInput === null) {
            return;
        }

        if (accept === undefined) {
            fileInput.removeAttribute('accept');
        } else {
            fileInput.setAttribute('accept', accept);
        }

        if (capture === undefined) {
            fileInput.removeAttribute('capture');
        } else {
            fileInput.setAttribute('capture', capture);
        }

        fileInput.click();
    }

    return (
        <>
            {isDraggingFiles
                ? (
                        <div className={canDrop ? 'drop-target' : 'drop-target is-refused'} role="status">
                            <p className="drop-target-text">{canDrop ? 'Drop to attach' : 'Attaching files is off here'}</p>
                        </div>
                    )
                : null}
            <AttachmentTray attachments={attachments} onRemove={onRemoveAttachment} />
            {mentionMatches.length === 0
                ? null
                : (
                        <div className="composer-mentions" aria-label="Send to">
                            {mentionMatches.map(name => (
                                <button
                                    key={name}
                                    type="button"
                                    className="composer-mention"
                                    // The message box keeps the focus, so a phone keeps its keyboard open.
                                    onPointerDown={(event) => {
                                        event.preventDefault();
                                    }}
                                    onClick={() => {
                                        chooseMention(name);
                                    }}
                                >
                                    {`@${name}`}
                                </button>
                            ))}
                        </div>
                    )}
            {activeCommand === undefined || openQuery === undefined
                ? null
                : (
                        <div className="composer-commands" id={commandListId} role="listbox" aria-label="Skills and commands">
                            {commandMatches.map(command => (
                                <button
                                    key={`${command.kind}-${command.name}`}
                                    ref={command === activeCommand ? commandOptionRef : undefined}
                                    id={command === activeCommand ? `${commandListId}-active` : undefined}
                                    type="button"
                                    role="option"
                                    tabIndex={-1}
                                    aria-selected={command === activeCommand}
                                    className="composer-command"
                                    // The message box keeps the focus, so a phone keeps its keyboard open.
                                    onMouseDown={(event) => {
                                        event.preventDefault();
                                    }}
                                    onClick={() => {
                                        chooseCommand(openQuery, command.name);
                                    }}
                                >
                                    <span className="composer-command-name">{`/${command.name}`}</span>
                                    <span className="composer-command-kind">{command.kind === 'skill' ? 'Bot skill' : 'CLI'}</span>
                                    <span className="composer-command-description">{command.description}</span>
                                </button>
                            ))}
                        </div>
                    )}
            <div className="composer">
                {canAttach
                    ? (
                            <PopoverMenu
                                label="Attachment options"
                                triggerLabel="Attach files"
                                triggerIcon={<PlusIcon />}
                                placement="above-start"
                            >
                                {close => (
                                    <>
                                        <PopoverMenuItem label="Choose file" icon={<FolderIcon />} close={close} onSelect={() => { openFilePicker(); }} />
                                        <PopoverMenuItem label="Take photo" icon={<CameraIcon />} close={close} onSelect={() => { openFilePicker('image/*', 'environment'); }} />
                                        <PopoverMenuItem label="Photo or video" icon={<ImageIcon />} close={close} onSelect={() => { openFilePicker('image/*,video/*'); }} />
                                    </>
                                )}
                            </PopoverMenu>
                        )
                    : null}
                <input ref={fileInputRef} className="composer-file-input" type="file" multiple hidden onChange={handleFilesChosen} />
                <PillField className="composer-field">
                    <div className="composer-text">
                        {hasCommands ? <ComposerHighlight parts={textParts} textAreaRef={textAreaRef} /> : null}
                        <textarea
                            ref={textAreaRef}
                            className={hasCommands ? 'composer-input has-commands' : 'composer-input'}
                            rows={1}
                            enterKeyHint={isTouchKeyboard ? 'enter' : 'send'}
                            placeholder={`Ask ${botName}...`}
                            value={draft}
                            aria-controls={activeCommand === undefined ? undefined : commandListId}
                            aria-activedescendant={activeCommand === undefined ? undefined : `${commandListId}-active`}
                            onChange={(event) => {
                                const { value, selectionEnd } = event.target;
                                const nextQuery = findSlashQuery(value, selectionEnd);

                                // Typing takes over from voice input, so listening stops before the typed text is kept.
                                stopListening();
                                setHistoryIndex(undefined);
                                setCommandIndex(0);
                                setSlashQuery(nextQuery);
                                setClosedListStart(current => (nextQuery?.start === current ? current : undefined));
                                updateDraft(value);
                                onTypingChange?.(value.trim().length > 0);
                            }}
                            onSelect={handleSelect}
                            onPaste={handlePaste}
                            onKeyDown={handleKeyDown}
                        />
                    </div>
                    {!hasMessageContent && onStartVoiceCall === undefined
                        ? null
                        : (
                                <button
                                    type="button"
                                    className={voice.isListening ? 'composer-mic is-listening' : 'composer-mic'}
                                    aria-label="Voice input"
                                    aria-pressed={voice.isListening}
                                    disabled={voice.isTranscribing}
                                    onClick={voice.toggle}
                                >
                                    <MicIcon />
                                </button>
                            )}
                </PillField>
                {showStop
                    ? (
                            <button type="button" className="send-button" aria-label="Stop" onClick={stopTurn}>
                                <svg viewBox="0 0 24 24" aria-hidden="true">
                                    <rect x="7" y="7" width="10" height="10" rx="1" />
                                </svg>
                            </button>
                        )
                    : !hasMessageContent
                            ? onStartVoiceCall !== undefined
                                ? (
                                        <button
                                            type="button"
                                            className={isVoiceCallActive ? 'send-button is-voice-call-active' : 'send-button'}
                                            aria-label={isVoiceCallActive ? 'Open voice call' : 'Start voice call'}
                                            onClick={() => {
                                                stopListening();
                                                onStartVoiceCall();
                                            }}
                                        >
                                            {isVoiceCallActive ? <WaveformIcon /> : <PhoneIcon />}
                                        </button>
                                    )
                                : (
                                        <button
                                            type="button"
                                            className={voice.isListening ? 'send-button is-listening' : 'send-button'}
                                            aria-label="Voice input"
                                            aria-pressed={voice.isListening}
                                            disabled={voice.isTranscribing}
                                            onClick={voice.toggle}
                                        >
                                            <WaveformIcon />
                                        </button>
                                    )
                            : (
                                    <button type="button" className="send-button" aria-label="Send" disabled={!canSend} onClick={sendDraft}>
                                        <SendArrowIcon />
                                    </button>
                                )}
            </div>
            <p className="voice-status" role="status">{voice.statusText ?? ''}</p>
        </>
    );
}

export { Composer };
export type { ComposerProps, DraftAttachment };
