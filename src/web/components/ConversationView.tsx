import { Suspense, createElement, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';

import type { BotSummary, ChatContextUsage, ChatMessage, ChatPersonCredentialsEvent, ChatWebhookUrlEvent, RunningBackgroundTask, RunningSubagent } from '../../shared/chatTypes.ts';
import type { SlashCommandSummary } from '../../shared/providerTypes.ts';
import { nextTap } from '../doubleTap.ts';
import type { Tap } from '../doubleTap.ts';
import type { DraftStore } from '../draftStore.ts';
import { lazyPanel } from '../lazyPanel.ts';
import { canReadAloud, useAutoRead } from '../readAloud.ts';
import type { MascotState } from '../mascotState.ts';
import { useMascotTricks } from '../useMascotTricks.ts';
import { countProviderChanges } from '../providerChanges.ts';
import { sentMessageTexts } from '../sentHistory.ts';
import { BUBBLE_DELAY_MS, isThinkingBubbleShown } from '../thinkingBubble.ts';
import { useDelayedFlag } from '../useDelayedFlag.ts';
import { BackgroundWorkBar } from './BackgroundWorkBar.tsx';
import type { StopTaskTarget } from './BackgroundWorkBar.tsx';
import { CloudMascot } from './CloudMascot.tsx';
import { Composer } from './Composer.tsx';
import { DraftBubble } from './DraftBubble.tsx';
import type { DraftAttachment } from './Composer.tsx';
import { MessageItem } from './MessageItem.tsx';
import { PopoverMenu, PopoverMenuItem, PopoverMenuSection } from './PopoverMenu.tsx';
import { ProviderPicker } from './ProviderPicker.tsx';
import { RoundButton } from './RoundButton.tsx';
import { RenameField } from './RenameField.tsx';
import { ThinkingBubble } from './ThinkingBubble.tsx';
import { UsageStrip } from './UsageStrip.tsx';
import { VoiceCallBar } from './VoiceCallBar.tsx';
import { VoiceCallSheet, VoiceKeyModal } from './VoiceCallSheet.tsx';
import { WebhookUrlNotice } from './WebhookUrlNotice.tsx';
import { PersonCredentialsNotice } from './PersonCredentialsNotice.tsx';
import { BackIcon, MoreIcon, PhoneIcon, SettingsIcon } from './icons.tsx';
import type { MessageActions } from './MessageItem.tsx';
import { useBackButton } from '../useBackButton.ts';
import { useVoiceCall } from '../useVoiceCall.ts';

// Within this many pixels of the top, the view asks for the page of older messages.
const LOAD_OLDER_THRESHOLD_PX = 40;
// Within this many pixels of the bottom, new messages keep the view at the bottom.
const NEAR_BOTTOM_PX = 40;

// Loaded on first use, because noVNC is large and only needed when the owner opens the screen.
const lazyDesktopPanel = lazyPanel(async () => {
    const panelModule = await import('./DesktopPanel.tsx');

    return panelModule.DesktopPanel;
});

interface ConversationViewProps {
    bot: BotSummary | undefined;
    // The chat on screen when it is a thread of the bot. The view then scrolls to the bottom when the owner switches thread.
    chatId?: string | undefined;
    // The chat switcher, shown under the header.
    threadBar?: ReactNode;
    // All the bots, to show the mascot of the bot that sent a hand-off.
    bots?: BotSummary[] | undefined;
    // The face of the bot's mascot while it is the live bot. Idle when not given.
    mascotState?: MascotState | undefined;
    messages: ChatMessage[];
    // The reply being streamed. Without it the view shows no draft.
    draftStore?: DraftStore | undefined;
    isRunning: boolean;
    // The tool the bot is using now, named in the thinking bubble. Unset when no tool runs.
    activeToolName?: string | undefined;
    onTypingChange?: ((isTyping: boolean) => void) | undefined;
    attachments: DraftAttachment[];
    isUploading: boolean;
    onRemoveAttachment: (attachmentId: string) => void;
    actions: MessageActions;
    hasOlderMessages?: boolean;
    isLoadingOlder?: boolean;
    // Lowest sequence across all loaded rows for this chat, including hidden tool rows, so auto-paging never stalls on an empty filtered page.
    oldestLoadedSequence?: number | undefined;
    onLoadOlder?: () => void;
    onOpenBotList: () => void;
    // Opens this bot's profile.
    onOpenProfile?: (() => void) | undefined;
    // Opens the chat of the bot that holds a provider sign-in. Without it the chat shows no provider picker and no plan usage.
    onOpenSetupChat?: ((setupBotId: string) => void) | undefined;
    // Saves a new name for the bot, after a double tap on its name. It answers why the name was refused, or nothing. Without it the name cannot be changed here.
    onRenameBot?: ((botId: string, name: string) => Promise<string | undefined>) | undefined;
    // Goes up each time the bot asks for the screen. The Screen panel opens then, so the owner sees the request at once.
    screenRequestId?: number | undefined;
    // Goes up each time the owner asks to see the screen. The panel then stays after the turn, until the owner closes it.
    screenWatchId?: number | undefined;
    // The message a tapped notification was about. The view scrolls to it once the messages are there, and reports it handled.
    focusMessageId?: string | undefined;
    // The sequence of that message, when it is known. The view then loads older pages until it reaches it.
    focusSequence?: number | undefined;
    onFocusHandled?: (() => void) | undefined;
    onSend: (text: string) => void;
    onStop: () => void;
    // What the bot does in the background, and how to end it. The bot can be talked to meanwhile.
    backgroundTasks?: string[] | undefined;
    backgroundTaskItems?: RunningBackgroundTask[] | undefined;
    // The subagents that work now, in the background or not.
    subagents?: RunningSubagent[] | undefined;
    // Real context usage of the active chat after its last turn.
    contextUsage?: ChatContextUsage | undefined;
    onStopBackgroundWork?: (() => void) | undefined;
    onStopTask?: ((target: StopTaskTarget) => void) | undefined;
    onAttach: (files: File[]) => void;
    // Webhook URLs the bot just made for this bot. Each is shown until the owner hides it.
    webhookUrls?: ChatWebhookUrlEvent[] | undefined;
    onHideWebhookUrl?: (hidden: ChatWebhookUrlEvent) => void;
    personCredentials?: ChatPersonCredentialsEvent[] | undefined;
    onHidePersonCredentials?: (hidden: ChatPersonCredentialsEvent) => void;
    // The other bots and the groups a message can start with, as @name.
    mentionNames?: string[] | undefined;
    // Reads the skills and CLI commands a message can start with, as /name.
    loadCommands?: (() => Promise<SlashCommandSummary[]>) | undefined;
    // Opens the Voice call settings panel under Account.
    onOpenVoiceSettings?: (() => void) | undefined;
}

// A message kept in place while older messages are added, and where it sat in the viewport.
interface OlderAnchor {
    messageId: string;
    offset: number;
}

function findMessageElement(messageListElement: HTMLElement, messageId: string): HTMLElement | undefined {
    const messageElements = messageListElement.querySelectorAll<HTMLElement>('[data-message-id]');

    return Array.from(messageElements)
        .find(element => element.dataset.messageId === messageId);
}

// The first message that is at least partly on screen, with its offset from the top of the viewport.
function topVisibleAnchor(messageListElement: HTMLElement): OlderAnchor | undefined {
    const messageElements = messageListElement.querySelectorAll<HTMLElement>('[data-message-id]');
    const topElement = Array.from(messageElements)
        .find(element => element.offsetTop + element.offsetHeight > messageListElement.scrollTop);
    const messageId = topElement?.dataset.messageId;

    if (topElement === undefined || messageId === undefined) {
        return undefined;
    }

    return { messageId, offset: topElement.offsetTop - messageListElement.scrollTop };
}

function ConversationView({
    bot,
    chatId,
    threadBar,
    bots,
    mascotState = 'idle',
    messages,
    draftStore,
    isRunning,
    activeToolName,
    onTypingChange,
    attachments,
    isUploading,
    onRemoveAttachment,
    actions,
    hasOlderMessages = false,
    isLoadingOlder = false,
    oldestLoadedSequence,
    onLoadOlder,
    onOpenBotList,
    onOpenProfile,
    onOpenSetupChat,
    onRenameBot,
    screenRequestId,
    screenWatchId,
    focusMessageId,
    focusSequence,
    onFocusHandled,
    onSend,
    onStop,
    backgroundTasks = [],
    backgroundTaskItems,
    subagents = [],
    contextUsage,
    onStopBackgroundWork,
    onStopTask,
    onAttach,
    webhookUrls = [],
    onHideWebhookUrl,
    personCredentials = [],
    onHidePersonCredentials,
    mentionNames,
    loadCommands,
    onOpenVoiceSettings,
}: ConversationViewProps): ReactElement {
    const messageListRef = useRef<HTMLDivElement>(null);
    const previousBotIdRef = useRef<string | undefined>(undefined);
    const previousOldestSequenceRef = useRef<number | undefined>(undefined);
    const previousNewestSequenceRef = useRef<number | undefined>(undefined);
    // The list height after the last change this view handled. Used for the near-bottom check.
    const previousScrollHeightRef = useRef(0);
    const olderAnchorRef = useRef<OlderAnchor | undefined>(undefined);
    const previousIsLoadingRef = useRef(false);
    // Cursor of the last auto-load attempt, keyed by chat and lowest loaded sequence.
    const autoLoadedCursorRef = useRef<string | undefined>(undefined);
    const focusLoadedOldestRef = useRef<number | undefined>(undefined);
    const isFocusInOlderPage = focusSequence !== undefined && hasOlderMessages && (messages[0]?.sequence ?? 0) > focusSequence;
    const botName = bot?.name ?? 'CloudBot';
    const sentHistory = useMemo(() => sentMessageTexts(messages), [messages]);
    const providerChangeCount = useMemo(() => countProviderChanges(messages), [messages]);
    const isBubbleDue = isThinkingBubbleShown({ isRunning, messages });
    const isThinkingShown = useDelayedFlag(isBubbleDue, BUBBLE_DELAY_MS);
    const [isDesktopOpen, setIsDesktopOpen] = useState(false);
    // True when the owner asked to see the screen, so the end of the turn does not close it.
    const [isScreenWatched, setIsScreenWatched] = useState(false);
    const autoRead = useAutoRead(bot?.id, messages, isRunning);
    const closeDesktop = useCallback(() => {
        setIsDesktopOpen(false);
        setIsScreenWatched(false);
    }, []);

    useBackButton(isDesktopOpen, closeDesktop);

    const [isMenuOpen, setIsMenuOpen] = useState(false);
    // Goes up when the owner taps the usage under the message box.
    const [usageRequestId, setUsageRequestId] = useState(0);
    // Goes up when the owner picks another provider in the menu.
    const [pickedProviderCount, setPickedProviderCount] = useState(0);
    // Goes up when the owner changes model or effort in the menu so the strip refreshes without flashing.
    const [pickedModelCount, setPickedModelCount] = useState(0);
    const [isRenaming, setIsRenaming] = useState(false);
    const lastNameTapRef = useRef<Tap | undefined>(undefined);
    const [shownBotId, setShownBotId] = useState(bot?.id);
    const [shownScreenRequestId, setShownScreenRequestId] = useState(screenRequestId);
    const [shownScreenWatchId, setShownScreenWatchId] = useState(screenWatchId);

    // React's pattern for state that follows a prop: reset it during render, not in an effect.
    if (shownBotId !== bot?.id) {
        setShownBotId(bot?.id);
        setIsRenaming(false);
    }

    // Each new request from the bot opens the Screen panel, even when the owner had closed it.
    if (shownScreenRequestId !== screenRequestId) {
        setShownScreenRequestId(screenRequestId);
        setIsDesktopOpen(true);
    }

    if (shownScreenWatchId !== screenWatchId) {
        setShownScreenWatchId(screenWatchId);
        setIsDesktopOpen(true);
        setIsScreenWatched(true);
    }
    const botId = chatId ?? bot?.id;
    const voiceCall = useVoiceCall({ botId, botName });
    const handleVoiceCallAction = useCallback(() => {
        if (voiceCall.isCallActive) {
            voiceCall.setExpanded(true);

            return;
        }

        void voiceCall.startCall();
    }, [voiceCall]);

    // Older messages are added above the ones on screen. The anchor message is kept at the same
    // place on screen, so growth below it in the same render cannot move the view. Without an anchor,
    // the near-bottom rule applies. A new bot, or a change at the bottom while the reader is near it,
    // scrolls to the bottom.
    // This effect is declared before the loading one, so it still sees the anchor when a page arrives.
    useLayoutEffect(() => {
        const messageListElement = messageListRef.current;

        if (messageListElement === null) {
            return;
        }

        const oldestSequence = messages[0]?.sequence;
        const previousOldestSequence = previousOldestSequenceRef.current;
        const isSameBot = previousBotIdRef.current === botId;
        const isOlderMessagesAdded = isSameBot
            && oldestSequence !== undefined
            && previousOldestSequence !== undefined
            && oldestSequence < previousOldestSequence;
        const distanceFromBottom = previousScrollHeightRef.current - messageListElement.scrollTop - messageListElement.clientHeight;
        const isNearBottom = distanceFromBottom <= NEAR_BOTTOM_PX;
        const anchor = olderAnchorRef.current;
        const anchoredElement = anchor === undefined ? undefined : findMessageElement(messageListElement, anchor.messageId);
        // A load that ends without older messages still removes the load button, which shifts the list.
        // That is restored from the anchor too.
        const isOlderLoadEnded = previousIsLoadingRef.current && !isLoadingOlder;
        const shouldRestoreAnchor = isOlderMessagesAdded || isOlderLoadEnded;

        if (shouldRestoreAnchor) {
            olderAnchorRef.current = undefined;
        }

        // Messages that arrive live rise into place. A loaded page does not. A stored reply takes the place of its
        // streamed draft, which already rose, so it stays still.
        const previousNewestSequence = previousNewestSequenceRef.current;

        if (isSameBot && !isOlderMessagesAdded && previousNewestSequence !== undefined) {
            messages
                .filter(message => message.sequence > previousNewestSequence)
                .filter(message => message.role !== 'assistant' || message.body.kind !== 'text')
                .forEach((message) => {
                    const element = findMessageElement(messageListElement, message.id);

                    element?.classList.add('is-entering');
                });
        }

        if (shouldRestoreAnchor && anchor !== undefined && anchoredElement !== undefined) {
            messageListElement.scrollTop = anchoredElement.offsetTop - anchor.offset;
        } else if (!isSameBot || isNearBottom) {
            messageListElement.scrollTop = messageListElement.scrollHeight;
        }

        previousBotIdRef.current = botId;
        previousOldestSequenceRef.current = oldestSequence;
        previousNewestSequenceRef.current = messages.at(-1)?.sequence;
        previousIsLoadingRef.current = isLoadingOlder;
        previousScrollHeightRef.current = messageListElement.scrollHeight;
        // The working bubble shows up after a delay, so its arrival scrolls the list too.
    }, [messages, botId, isLoadingOlder, isThinkingShown]);

    // Each frame of a streamed reply keeps a reader at the bottom there, with no render of this view.
    const followDraft = useCallback(() => {
        const messageListElement = messageListRef.current;

        if (messageListElement === null) {
            return;
        }

        const distanceFromBottom = previousScrollHeightRef.current - messageListElement.scrollTop - messageListElement.clientHeight;

        if (distanceFromBottom <= NEAR_BOTTOM_PX) {
            messageListElement.scrollTop = messageListElement.scrollHeight;
        }

        previousScrollHeightRef.current = messageListElement.scrollHeight;
    }, []);

    // Back on the app, after the screen was off or another app was open, the chat follows the newest message. The
    // reload that the event stream does then lands at the bottom too, since the list counts as near the bottom.
    useEffect(() => {
        const followNewest = (): void => {
            const messageListElement = messageListRef.current;

            if (document.visibilityState !== 'visible' || messageListElement === null) {
                return;
            }

            messageListElement.scrollTop = messageListElement.scrollHeight;
            previousScrollHeightRef.current = messageListElement.scrollHeight;
        };

        document.addEventListener('visibilitychange', followNewest);

        return () => {
            document.removeEventListener('visibilitychange', followNewest);
        };
    }, []);

    // The phone keyboard and a taller composer make the list shorter. Its scroll stays where it was, which hides the
    // newest messages under the keyboard. A reader who was at the bottom before the change stays at the bottom.
    useEffect(() => {
        const messageListElement = messageListRef.current;

        if (messageListElement === null || typeof ResizeObserver === 'undefined') {
            return;
        }

        let observedHeight = messageListElement.clientHeight;
        const observer = new ResizeObserver(() => {
            const distanceFromBottom = messageListElement.scrollHeight - messageListElement.scrollTop - observedHeight;

            observedHeight = messageListElement.clientHeight;

            if (distanceFromBottom <= NEAR_BOTTOM_PX) {
                messageListElement.scrollTop = messageListElement.scrollHeight;
                previousScrollHeightRef.current = messageListElement.scrollHeight;
            }
        });

        observer.observe(messageListElement);

        return () => {
            observer.disconnect();
        };
    }, []);

    // A tapped notification names a message. It is scrolled into view once the list has messages, found or not,
    // so a message that is not in the newest page never scrolls the view later. This effect follows the bottom scroll above.
    // A search hit also says where the message sits, so the view waits while the older pages that hold it load.
    useLayoutEffect(() => {
        const messageListElement = messageListRef.current;

        if (focusMessageId === undefined || messageListElement === null || messages.length === 0) {
            return;
        }

        const focusedElement = findMessageElement(messageListElement, focusMessageId);

        if (focusedElement === undefined && isFocusInOlderPage && (isLoadingOlder || focusLoadedOldestRef.current !== messages[0]?.sequence)) {
            return;
        }

        focusedElement?.scrollIntoView({ block: 'center' });
        focusedElement?.classList.add('is-focused');
        focusedElement?.addEventListener('animationend', () => {
            focusedElement.classList.remove('is-focused');
        }, { once: true });
        onFocusHandled?.();
    }, [focusMessageId, isFocusInOlderPage, isLoadingOlder, messages, onFocusHandled]);

    // Asks for the next older page while the search hit is not on the list. It asks once per oldest message, so a failed load ends the wait.
    useEffect(() => {
        const messageListElement = messageListRef.current;
        const oldestSequence = messages[0]?.sequence;

        if (focusMessageId === undefined || messageListElement === null || !isFocusInOlderPage || isLoadingOlder || oldestSequence === focusLoadedOldestRef.current) {
            return;
        }

        if (findMessageElement(messageListElement, focusMessageId) === undefined) {
            focusLoadedOldestRef.current = oldestSequence;
            onLoadOlder?.();
        }
    }, [focusMessageId, isFocusInOlderPage, isLoadingOlder, messages, onLoadOlder]);

    // Anchors the message at the top of the screen when a load starts. Drops the anchor when no load runs.
    useLayoutEffect(() => {
        const messageListElement = messageListRef.current;

        olderAnchorRef.current = isLoadingOlder && messageListElement !== null
            ? topVisibleAnchor(messageListElement)
            : undefined;
    }, [isLoadingOlder]);

    // A list too short to scroll never sends a scroll, so it asks for the older page itself until it fills the screen.
    // It asks once per loaded cursor, so a failed load is not retried in a loop, while an empty filtered page still advances.
    useEffect(() => {
        const messageListElement = messageListRef.current;

        if (!hasOlderMessages) {
            autoLoadedCursorRef.current = undefined;

            return;
        }

        const pagingSequence = oldestLoadedSequence ?? messages[0]?.sequence;
        const autoLoadCursor = `${botId ?? ''}:${pagingSequence === undefined ? 'empty' : String(pagingSequence)}`;

        if (messageListElement === null || isLoadingOlder || autoLoadCursor === autoLoadedCursorRef.current) {
            return;
        }

        if (messageListElement.clientHeight > 0 && messageListElement.scrollHeight <= messageListElement.clientHeight) {
            autoLoadedCursorRef.current = autoLoadCursor;
            onLoadOlder?.();
        }
    }, [botId, messages, oldestLoadedSequence, hasOlderMessages, isLoadingOlder, onLoadOlder]);

    useMascotTricks(mascotState === 'idle' && !isRenaming, bot?.id);

    function handleScroll(): void {
        const messageListElement = messageListRef.current;

        if (messageListElement === null) {
            return;
        }

        // While a page is pending, the reader may scroll. The anchor follows the reader.
        if (isLoadingOlder) {
            olderAnchorRef.current = topVisibleAnchor(messageListElement);

            return;
        }

        if (!hasOlderMessages) {
            return;
        }

        if (messageListElement.scrollTop <= LOAD_OLDER_THRESHOLD_PX) {
            onLoadOlder?.();
        }
    }

    return (
        <section className="conversation">
            <header className="conversation-header">
                <RoundButton label="Show bots" onClick={onOpenBotList}><BackIcon /></RoundButton>
                {isRenaming && bot !== undefined && onRenameBot !== undefined
                    ? (
                            <div className="bot-pill">
                                <CloudMascot color={bot.mascotColor} shape={bot.mascotShape} eyes={bot.mascotEyes} state={mascotState} size={28} isActive />
                                <RenameField
                                    name={bot.name}
                                    label={`Name of ${bot.name}`}
                                    className="bot-pill-name"
                                    onSubmit={newName => onRenameBot(bot.id, newName)}
                                    onClose={() => {
                                        setIsRenaming(false);
                                    }}
                                />
                            </div>
                        )
                    : (
                            <button
                                type="button"
                                className="bot-pill"
                                data-working={isRunning ? 'true' : undefined}
                                aria-label="Open bot profile"
                                onClick={onOpenProfile}
                            >
                                {bot === undefined ? null : <CloudMascot color={bot.mascotColor} shape={bot.mascotShape} eyes={bot.mascotEyes} state={mascotState} size={28} isActive />}
                                <span
                                    className="bot-pill-name"
                                    onPointerUp={(event) => {
                                        // A double tap on the name of the bot renames it.
                                        const result = nextTap(lastNameTapRef.current, bot?.id ?? '', event.timeStamp);

                                        lastNameTapRef.current = result.tap;

                                        if (result.isDouble && event.button === 0 && onRenameBot !== undefined && bot !== undefined) {
                                            setIsRenaming(true);
                                        }
                                    }}
                                >
                                    {botName}
                                </span>
                            </button>
                        )}
                <PopoverMenu label="Conversation options" triggerLabel="More options" triggerIcon={<MoreIcon />} placement="below-end" variant="panel" isOpen={isMenuOpen} onOpenChange={setIsMenuOpen}>
                    {(close, isOptionsOpen) => (
                        <>
                            {bot === undefined || onOpenSetupChat === undefined
                                ? null
                                : (
                                        <ProviderPicker
                                            key={bot.id}
                                            botId={bot.id}
                                            isOpen={isOptionsOpen}
                                            changeCount={providerChangeCount}
                                            usageRequestId={usageRequestId}
                                            contextUsage={contextUsage}
                                            onOpenSetupChat={onOpenSetupChat}
                                            onProviderChanged={() => {
                                                setPickedProviderCount(count => count + 1);
                                            }}
                                            onModelChanged={() => {
                                                setPickedModelCount(count => count + 1);
                                            }}
                                            onClose={close}
                                        />
                                    )}
                            <PopoverMenuSection title="Voice">
                                {bot === undefined
                                    ? null
                                    : (
                                            <PopoverMenuItem
                                                label={voiceCall.isCallActive ? 'Open voice call' : 'Start voice call'}
                                                icon={<PhoneIcon />}
                                                close={close}
                                                onSelect={handleVoiceCallAction}
                                            />
                                        )}
                                {onOpenVoiceSettings === undefined
                                    ? null
                                    : (
                                            <PopoverMenuItem
                                                label="Voice call settings"
                                                icon={<SettingsIcon />}
                                                close={close}
                                                onSelect={onOpenVoiceSettings}
                                            />
                                        )}
                                {canReadAloud()
                                    ? (
                                            <label className="auto-read-option">
                                                <input
                                                    type="checkbox"
                                                    checked={autoRead.isAutoRead}
                                                    onChange={(event) => {
                                                        autoRead.setAutoRead(event.target.checked);
                                                    }}
                                                />
                                                <span>Read replies aloud</span>
                                            </label>
                                        )
                                    : null}
                            </PopoverMenuSection>
                        </>
                    )}
                </PopoverMenu>
            </header>
            {/* Notices and the Screen panel sit below the pill, so their title and Close stay clear of it. Empty when none show. */}
            <div className="conversation-top">
                {bot !== undefined && voiceCall.isCallActive
                    ? <VoiceCallBar bot={bot} call={voiceCall} />
                    : null}
                {voiceCall.errorText === undefined
                    ? null
                    : (
                            <div className="voice-call-error-notice" role="alert">
                                <span>{voiceCall.errorText}</span>
                                <button
                                    type="button"
                                    className="voice-call-error-dismiss"
                                    aria-label="Dismiss voice call error"
                                    onClick={voiceCall.clearError}
                                >
                                    ×
                                </button>
                            </div>
                        )}
                {threadBar}
                {onHideWebhookUrl === undefined
                    ? null
                    : webhookUrls.map(notice => (
                            <WebhookUrlNotice
                                key={notice.url}
                                name={notice.name}
                                url={notice.url}
                                onHide={() => { onHideWebhookUrl(notice); }}
                            />
                        ))}
                {onHidePersonCredentials === undefined
                    ? null
                    : personCredentials.map(notice => (
                            <PersonCredentialsNotice
                                key={notice.name}
                                name={notice.name}
                                address={notice.address}
                                password={notice.password}
                                onHide={() => { onHidePersonCredentials(notice); }}
                            />
                        ))}
                {isDesktopOpen
                    ? (
                            <Suspense fallback={<p className="desktop-status">Loading the screen...</p>}>
                                {createElement(lazyDesktopPanel, {
                                    onClose: closeDesktop,
                                    isBotDone: !isRunning && !isScreenWatched,
                                })}
                            </Suspense>
                        )
                    : null}
            </div>
            <div className="message-list" ref={messageListRef} onScroll={handleScroll}>
                {/* Older messages load on scroll, with no button. The line stays while more exist, so the list does not jump when a load starts. */}
                {hasOlderMessages
                    ? <p className="load-older-status" role="status">{isLoadingOlder ? 'Loading older messages...' : ''}</p>
                    : null}
                {messages.map(message => (
                    <div key={message.id} data-message-id={message.id}>
                        <MessageItem
                            message={message}
                            actions={actions}
                            bots={bots}
                        />
                    </div>
                ))}
                {draftStore === undefined ? null : <DraftBubble store={draftStore} botId={botId} onTextChange={followDraft} />}
                {isThinkingShown && bot !== undefined
                    ? <ThinkingBubble activeToolName={activeToolName} mascotColor={bot.mascotColor} mascotShape={bot.mascotShape} />
                    : null}
            </div>
            {onStopBackgroundWork === undefined
                ? null
                : (
                        <BackgroundWorkBar
                            key={botId}
                            tasks={backgroundTasks}
                            taskItems={backgroundTaskItems}
                            subagents={subagents}
                            onStop={onStopBackgroundWork}
                            onStopTask={onStopTask}
                        />
                    )}
            <Composer
                botName={botName}
                draftKey={botId}
                isRunning={isRunning}
                attachments={attachments}
                isUploading={isUploading}
                onRemoveAttachment={onRemoveAttachment}
                onTypingChange={onTypingChange}
                sentHistory={sentHistory}
                mentionNames={mentionNames}
                loadCommands={loadCommands}
                onSend={onSend}
                onStop={onStop}
                onAttach={onAttach}
                onStartVoiceCall={bot === undefined ? undefined : handleVoiceCallAction}
                isVoiceCallActive={voiceCall.isCallActive}
            />
            {bot !== undefined && voiceCall.isCallActive && voiceCall.isExpanded
                ? <VoiceCallSheet bot={bot} call={voiceCall} />
                : null}
            {voiceCall.isKeySetupOpen
                ? (
                        <VoiceKeyModal
                            canManageKey={voiceCall.canManageKey}
                            isSaving={voiceCall.isSavingKey}
                            errorText={voiceCall.keySetupError}
                            onSubmit={voiceCall.submitApiKeyAndCall}
                            onClose={voiceCall.closeKeySetup}
                        />
                    )
                : null}
            {bot === undefined || onOpenSetupChat === undefined
                ? null
                : (
                        <UsageStrip
                            key={bot.id}
                            botId={bot.id}
                            isRunning={isRunning}
                            changeCount={providerChangeCount + pickedProviderCount}
                            refreshCount={pickedModelCount}
                            contextUsage={contextUsage}
                            onOpen={() => {
                                setIsMenuOpen(true);
                                setUsageRequestId(requestId => requestId + 1);
                            }}
                        />
                    )}
        </section>
    );
}

export { ConversationView };
export type { ConversationViewProps };
