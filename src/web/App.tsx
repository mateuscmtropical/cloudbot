import { startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useOptimistic, useRef, useState } from 'react';
import type { ReactElement } from 'react';

import type { BotSummary, ChatContextUsage, ChatEvent, ChatMessage, ChatPersonCredentialsEvent, ChatWebhookUrlEvent, RunningBackgroundTask, RunningSubagent } from '../shared/chatTypes.ts';
import type { ChannelDetail, ChannelSettings, ChannelSummary } from '../shared/channelTypes.ts';
import type { MascotLook } from '../shared/mascot.ts';
import type { MessageSearchHit } from '../shared/searchTypes.ts';
import { BotList } from './components/BotList.tsx';
import { ChannelView } from './components/ChannelView.tsx';
import { ConfirmDialog } from './components/ConfirmDialog.tsx';
import { GroupDialog } from './components/GroupDialog.tsx';
import { ThreadBar } from './components/ThreadBar.tsx';
import type { MessageActions } from './components/MessageItem.tsx';
import { deriveMascotState } from './mascotState.ts';
import { useBackButton } from './useBackButton.ts';
import { NARROW_SCREEN_QUERY, useSwipeMenu } from './useSwipeMenu.ts';
import { findConversationMascot, startMascotHop } from './mascotHop.ts';
import type { MascotHop, MascotHopPoint } from './mascotHop.ts';
import { useAppUpdate } from './useAppUpdate.ts';
import { usePullToRefresh } from './usePullToRefresh.ts';
import { announceAppReturn, describeAppReturn, readAppReturn } from './appReturn.ts';
import type { DraftAttachment } from './components/Composer.tsx';
import type { StopTaskTarget } from './components/BackgroundWorkBar.tsx';
import { ConversationView } from './components/ConversationView.tsx';
import { PullIndicator } from './components/PullIndicator.tsx';
import { UpdateBanner } from './components/UpdateBanner.tsx';
import { changeBotMascot, createBot, createChannel, deleteBot, deleteChannel, getChannel, updateChannel, getScreenHolder, listBots, listChannels, listMessages, listSlashCommands, postChannelMessage, RequestFailedError, stopChannel, sendMessage, stopTask, stopTurn, submitChoice, submitCode, submitSecret, subscribeToAllBotEvents, subscribeToEvents, uploadAttachments, listUploads, removeUpload, renameBot } from './apiClient.ts';
import { mergeLoadedUploads } from './attachmentChips.ts';
import { loadSeen, markUnread, saveSeen, unreadChatIds, updateSeen } from './unreadMarks.ts';
import { applyTabIcon } from './tabIcon.ts';
import { MESSAGE_PAGE_SIZE, mergeMessages, removeMessages, upsertLiveMessage, upsertMessage } from './messageList.ts';
import { withoutToolRows } from './thinkingBubble.ts';
import { openSignInTab, settleSignInTab, SIGN_IN_TAB_WAIT_MS } from './signInTab.ts';
import type { SignInTab } from './signInTab.ts';
import { describePushResult, disablePushNotifications, enablePushNotifications, readNotificationTarget, useNotificationOpen } from './pushClient.ts';
import type { NotificationTarget } from './pushClient.ts';
import { DISABLE_NOTIFICATIONS_CHOICE_ID, ENABLE_NOTIFICATIONS_CHOICE_ID } from '../shared/pushTypes.ts';
import { ADD_PASSKEY_CHOICE_ID, REMOVE_PASSKEY_CHOICE_ID } from '../shared/passkeyTypes.ts';
import { addPasskey, describePasskeyResult, removePasskey } from './passkeyClient.ts';
import { SignInScreen } from './components/SignInScreen.tsx';
import { PeopleHubHint } from './components/PeopleHubHint.tsx';
import { GroupMembersPanel } from './components/GroupMembersPanel.tsx';
import type { GroupRole, MyGroup } from '../shared/peopleTypes.ts';
import { createDraftStore, EMPTY_DRAFT } from './draftStore.ts';
import { AccountPanel, ActionLogPanel, AppUpdatePanel, BotProfilePanel, ConnectAppsPanel, MemoryBackupPanel, MemorySettingsPanel, PeoplePanel, UsagePanel, VoiceSettingsPanel } from './components/lazyPanels.tsx';
import { getHubContext, listMyGroups } from './peopleClient.ts';
import type { HubRole } from './peopleClient.ts';

// An answer equal to the state keeps the old reference, so nothing that depends on it runs again.
function keepIfSame<Value>(previous: Value, next: Value): Value {
    const previousJson = JSON.stringify(previous);

    return previousJson === JSON.stringify(next) ? previous : next;
}

// The row of a finished channel tool. It may have made, changed or deleted a channel.
function isChannelToolRow(event: ChatEvent): boolean {
    return event.type === 'message'
        && event.message.body.kind === 'toolActivity'
        && event.message.body.toolName.includes('channel');
}

interface OlderPagingState {
    // False once the list reached the beginning, so there is nothing older to load.
    hasMore: boolean;
    isLoading: boolean;
}

// Messages and paging share one state, so a decision about a response and the update it causes
// are made in one updater, against the state that is actually being updated.
interface ChatState {
    messages: ChatMessage[];
    olderPaging: Record<string, OlderPagingState | undefined>;
}

interface FinishedTurn {
    botId: string;
}

// The message the chat should scroll to. A search hit also knows its place, so older pages load until it shows.
interface FocusMessage {
    id: string;
    sequence?: number;
}

// The subagents of a bot and its other work beside the chat. The line above the message box names them.
interface BackgroundWork {
    botId: string;
    tasks: string[];
    taskItems: RunningBackgroundTask[];
    subagents: RunningSubagent[];
    contextUsage?: ChatContextUsage | undefined;
}

// A pending stop action awaiting explicit owner confirmation in the confirm dialog.
type PendingStop =
    | { kind: 'turn'; chatId: string; botName: string; hasBackgroundWork: boolean }
    | { kind: 'background'; chatId: string; summary: string }
    | { kind: 'task'; chatId: string; taskId: string; description: string; itemKind: 'subagent' | 'task' }
    | { kind: 'channel'; channelId: string; channelName: string };

function describeBackgroundSummary(work: BackgroundWork | undefined): string {
    if (work === undefined) {
        return 'all running background work';
    }

    const subagentCount = work.subagents.filter(subagent => subagent.isInBackground).length;
    const taskCount = work.taskItems.length > 0 ? work.taskItems.length : work.tasks.length;
    const parts: string[] = [];

    if (subagentCount > 0) {
        parts.push(subagentCount === 1 ? '1 background subagent' : `${String(subagentCount)} background subagents`);
    }

    if (taskCount > 0) {
        parts.push(taskCount === 1 ? '1 background task' : `${String(taskCount)} background tasks`);
    }

    return parts.length === 0 ? 'all running background work' : parts.join(' and ');
}

function describePendingStop(pending: PendingStop): { title: string; message: string } {
    switch (pending.kind) {
        case 'turn':
            return {
                title: pending.botName === '' ? 'Stop reply?' : `Stop ${pending.botName}?`,
                message: pending.hasBackgroundWork
                    ? 'This will stop the current reply. Running background work will keep going.'
                    : 'This will stop the current reply.',
            };
        case 'background':
            return {
                title: 'Stop background work?',
                message: `This will stop ${pending.summary}.`,
            };
        case 'task':
            return {
                title: pending.itemKind === 'subagent' ? 'Stop subagent?' : 'Stop task?',
                message: `This will stop "${pending.description}". The main chat and other tasks will keep running.`,
            };
        case 'channel':
            return {
                title: pending.channelName === '' ? 'Stop group?' : `Stop ${pending.channelName}?`,
                message: 'This will stop the current group round.',
            };
    }
}

function isPendingStopStillActive(
    pending: PendingStop,
    state: {
        chatId: string | undefined;
        isRunning: boolean;
        backgroundWork: BackgroundWork | undefined;
        selectedChannelId: string | undefined;
        hasActiveChannelRound: boolean;
    },
): boolean {
    switch (pending.kind) {
        case 'turn':
            return state.chatId === pending.chatId && state.isRunning;
        case 'background': {
            if (state.chatId !== pending.chatId || state.backgroundWork?.botId !== pending.chatId) {
                return false;
            }

            const hasTasks = state.backgroundWork.tasks.length > 0 || state.backgroundWork.taskItems.length > 0;
            const hasBgSubagents = state.backgroundWork.subagents.some(subagent => subagent.isInBackground);

            return hasTasks || hasBgSubagents;
        }
        case 'task': {
            if (state.chatId !== pending.chatId || state.backgroundWork?.botId !== pending.chatId) {
                return false;
            }

            const hasSubagent = state.backgroundWork.subagents.some(subagent => subagent.id === pending.taskId);
            const hasTaskItem = state.backgroundWork.taskItems.some(task => task.id === pending.taskId);

            return hasSubagent || hasTaskItem;
        }
        case 'channel':
            return state.selectedChannelId === pending.channelId && state.hasActiveChannelRound;
    }
}

// The tool a bot is using now. Only the thinking bubble reads it.
interface ActiveTool {
    botId: string;
    toolName: string;
}

interface MascotHopRequest {
    requestId: number;
    targetBotId: string;
    sourceMascot: HTMLElement;
    rowEdge: MascotHopPoint;
}

const emptyChatState: ChatState = { messages: [], olderPaging: {} };
const CONVERSATION_LOAD_ERROR_TEXT = 'Could not load the conversation.';
const OLDER_ERROR_TEXT = 'Could not load older messages.';
const GROUP_ROLE_LABELS: Record<GroupRole, string> = { owner: 'Group owner', admin: 'Group admin', member: 'Group member' };
const UPLOADS_LOAD_ERROR_TEXT = 'Could not load the attached files.';
// How long the done face shows after a turn ends, before the bot shows its normal face again.
const DONE_FACE_DURATION_MS = 2000;

function lowestSequenceOf(messages: ChatMessage[], botId: string): number {
    const botSequences = messages
        .filter(message => message.botId === botId)
        .map(message => message.sequence);

    return Math.min(Infinity, ...botSequences);
}

// Each request for a bot takes the next number. A response with an older number is out of date.
function nextGeneration(generations: Record<string, number>, botId: string): number {
    const generation = currentGeneration(generations, botId) + 1;

    generations[botId] = generation;

    return generation;
}

function currentGeneration(generations: Record<string, number>, botId: string): number {
    return generations[botId] ?? 0;
}

function withPaging(
    olderPaging: Record<string, OlderPagingState | undefined>,
    botId: string,
    changes: Partial<OlderPagingState>,
): Record<string, OlderPagingState | undefined> {
    const previousState = olderPaging[botId] ?? { hasMore: true, isLoading: false };

    return { ...olderPaging, [botId]: { ...previousState, ...changes } };
}

// Messages come in bursts, so the list is reloaded once the burst ends.
const REFRESH_DELAY_MS = 400;

function App(): ReactElement {
    const [bots, setBots] = useState<BotSummary[]>([]);
    const [selectedBotId, setSelectedBotId] = useState<string | undefined>(undefined);
    const [highlightedBotId, highlightBot] = useOptimistic(selectedBotId);
    // The thread each bot has open. A bot with none open shows its own chat. Everything about the chat itself (messages,
    // sending, files, the live stream) follows chatId, and everything about the bot (profile, list, memory) follows selectedBotId.
    const [threadByBot, setThreadByBot] = useState<Record<string, string>>({});
    const chatId = selectedBotId === undefined ? undefined : (threadByBot[selectedBotId] ?? selectedBotId);
    // Goes up when a thread may have changed, so the thread bar loads its chats again.
    const [threadRefreshKey, setThreadRefreshKey] = useState(0);
    // The newest message of each bot that the owner has seen. A closed chat with a newer one shows as unread.
    const [seenSequences, setSeenSequences] = useState(loadSeen);
    const nextSeenSequences = updateSeen(seenSequences, bots, chatId);

    if (nextSeenSequences !== seenSequences) {
        setSeenSequences(nextSeenSequences);
    }

    const unreadIds = useMemo(() => unreadChatIds(bots, nextSeenSequences, chatId), [bots, nextSeenSequences, chatId]);
    const botsWithUnread = useMemo(() => markUnread(bots, unreadIds, selectedBotId), [bots, unreadIds, selectedBotId]);
    // A channel replaces the bot's conversation while it is selected. Only one of the two is shown.
    const [selectedChannelId, setSelectedChannelId] = useState<string | undefined>(undefined);
    const [channels, setChannels] = useState<ChannelSummary[]>([]);
    const [channelListVersion, setChannelListVersion] = useState(0);
    const botIdList = bots.map(bot => bot.id);
    const botIdsKey = botIdList.join(',');
    const [channelDetail, setChannelDetail] = useState<ChannelDetail | undefined>(undefined);
    // Goes up each time the event stream says the open channel changed, which reloads it.
    const [channelVersion, setChannelVersion] = useState(0);
    const selectedChannelIdRef = useRef<string | undefined>(undefined);
    const [groupDialog, setGroupDialog] = useState<'new' | 'edit' | undefined>(undefined);
    const [chatState, setChatState] = useState<ChatState>(emptyChatState);
    const [draftStore] = useState(() => createDraftStore());
    const [runningBotId, setRunningBotId] = useState<string | undefined>(undefined);
    // The bot whose turn is running, read by the turn event handler. The state above is for rendering.
    const runningBotIdRef = useRef<string | undefined>(undefined);
    // What the chat on screen still does in the background, as its last turn event said.
    const [backgroundWork, setBackgroundWork] = useState<BackgroundWork | undefined>(undefined);
    const [pendingStop, setPendingStop] = useState<PendingStop | undefined>(undefined);
    // The bot the owner pressed Stop for. Its turn ending is not a finish, so it shows no done face.
    const stoppedBotIdRef = useRef<string | undefined>(undefined);
    // A turn that ended just now. It drives the done face for a moment, and each end is a new object.
    const [finishedTurn, setFinishedTurn] = useState<FinishedTurn | undefined>(undefined);
    // The tool a bot is using now. It clears when the bot writes a reply or the turn ends.
    const [activeTool, setActiveTool] = useState<ActiveTool | undefined>(undefined);
    // True while the composer has text. It drives the typing face of the live bot.
    const [isOwnerTyping, setIsOwnerTyping] = useState(false);
    // Webhook URLs the bot made, kept in memory only, each until the owner hides it.
    const [webhookUrls, setWebhookUrls] = useState<ChatWebhookUrlEvent[]>([]);
    // One-time person sign-in details stay in this page's memory until the owner hides them.
    const [personCredentials, setPersonCredentials] = useState<ChatPersonCredentialsEvent[]>([]);
    // Counts the screen requests of the bot on screen. Each new count opens the Screen panel.
    const [screenRequestId, setScreenRequestId] = useState(0);
    // Counts the times the owner asked to see the screen. Each new count opens the panel until the owner closes it.
    const [screenWatchId, setScreenWatchId] = useState(0);
    // The screen holder seen on the last check. The Screen panel opens only when it changes to the owner.
    const lastScreenHolderRef = useRef<string | undefined>(undefined);
    const [isBotListOpen, setIsBotListOpen] = useState(false);
    const [hubRole, setHubRole] = useState<HubRole>('standalone');
    const [personName, setPersonName] = useState<string | undefined>(undefined);
    const [groupRole, setGroupRole] = useState<GroupRole | undefined>(undefined);
    const [sharedGroups, setSharedGroups] = useState<MyGroup[]>([]);
    const [isPeopleOpen, setIsPeopleOpen] = useState(false);
    const [isAccountOpen, setIsAccountOpen] = useState(false);
    const [isActionLogOpen, setIsActionLogOpen] = useState(false);
    const [isMemoryBackupsOpen, setIsMemoryBackupsOpen] = useState(false);
    const [isMemorySettingsOpen, setIsMemorySettingsOpen] = useState(false);
    const [isVoiceSettingsOpen, setIsVoiceSettingsOpen] = useState(false);
    const [isAppUpdateOpen, setIsAppUpdateOpen] = useState(false);
    const [isUsageOpen, setIsUsageOpen] = useState(false);
    const [isBotProfileOpen, setIsBotProfileOpen] = useState(false);
    // The connected remote MCP servers panel, opened from the sidebar.
    // It opens by itself when the owner comes back from an app's sign-in page.
    const [initialSearch] = useState(() => window.location.search);
    const [appReturn] = useState(() => readAppReturn(initialSearch));
    const [isConnectAppsOpen, setIsConnectAppsOpen] = useState(appReturn !== undefined);
    const [isNarrowScreen] = useState(() => window.matchMedia(NARROW_SCREEN_QUERY).matches);

    // The back button closes the newest open panel. On a phone, back from the chat opens the bot list, like the
    // arrow in the header, and back from the list leaves the app.
    useBackButton(isNarrowScreen && !isBotListOpen, () => {
        setIsBotListOpen(true);
    });
    // On a thread, back returns to the bot's own chat before it opens the bot list.
    useBackButton(selectedBotId !== undefined && chatId !== selectedBotId, () => {
        if (selectedBotId !== undefined) {
            setThreadByBot(previous => ({ ...previous, [selectedBotId]: selectedBotId }));
        }
    });
    useBackButton(isBotListOpen, () => {
        setIsBotListOpen(false);
    });
    useBackButton(isPeopleOpen, () => {
        setIsPeopleOpen(false);
    });
    useBackButton(isAccountOpen, () => {
        setIsAccountOpen(false);
    });
    useBackButton(isActionLogOpen, () => {
        setIsActionLogOpen(false);
    });
    useBackButton(isMemoryBackupsOpen, () => {
        setIsMemoryBackupsOpen(false);
    });
    useBackButton(isMemorySettingsOpen, () => {
        setIsMemorySettingsOpen(false);
    });
    useBackButton(isVoiceSettingsOpen, () => {
        setIsVoiceSettingsOpen(false);
    });
    useBackButton(isUsageOpen, () => {
        setIsUsageOpen(false);
    });
    useBackButton(isAppUpdateOpen, () => {
        setIsAppUpdateOpen(false);
    });
    useBackButton(isBotProfileOpen, () => {
        setIsBotProfileOpen(false);
    });
    useBackButton(isConnectAppsOpen, () => {
        setIsConnectAppsOpen(false);
    });

    // The sign-in opened in a new window. That window tells the first one and closes itself.
    // If the browser keeps it open, it stays as it is, with the panel and the notice.
    useEffect(() => {
        if (appReturn === undefined) {
            return;
        }

        announceAppReturn(initialSearch);
        window.close();
    }, [appReturn, initialSearch]);
    const [errorText, setErrorText] = useState<string | undefined>(undefined);
    const [needsSignIn, setNeedsSignIn] = useState(false);
    // Chips per bot: files still uploading, and the files the server holds for the next message.
    const [attachmentsByBot, setAttachmentsByBot] = useState<Record<string, DraftAttachment[]>>({});
    // A reply arrived while the tab was hidden. The tab icon shows a dot until the owner looks at the tab again.
    const [hasUnreadReply, setHasUnreadReply] = useState(false);
    // The message a tapped notification was about. The conversation scrolls to it once, then clears it.
    const [focusMessage, setFocusMessage] = useState<FocusMessage | undefined>(undefined);
    const [mascotHopRequest, setMascotHopRequest] = useState<MascotHopRequest | undefined>(undefined);
    const mascotHopRequestIdRef = useRef(0);
    const startedMascotHopRequestIdRef = useRef<number | undefined>(undefined);
    const mascotHopRef = useRef<MascotHop | undefined>(undefined);

    useEffect(() => {
        if (finishedTurn === undefined) {
            return undefined;
        }

        const timer = setTimeout(() => {
            setFinishedTurn(undefined);
        }, DONE_FACE_DURATION_MS);

        return () => {
            clearTimeout(timer);
        };
    }, [finishedTurn]);

    // The tab icon shows the thinking face while the open bot works, and a dot for its unread reply.
    // Only the open bot has a live stream, so other bots do not change the icon.
    useEffect(() => {
        applyTabIcon({ isWorking: runningBotId !== undefined, hasUnreadReply });
    }, [runningBotId, hasUnreadReply]);

    // Looking at the tab again clears the dot.
    useEffect(() => {
        function clearUnreadReply(): void {
            if (!document.hidden) {
                setHasUnreadReply(false);
            }
        }

        document.addEventListener('visibilitychange', clearUnreadReply);

        return () => {
            document.removeEventListener('visibilitychange', clearUnreadReply);
        };
    }, []);

    const messagesRef = useRef<ChatMessage[]>([]);
    const selectedBotIdRef = useRef<string | undefined>(undefined);
    const chatIdRef = useRef<string | undefined>(undefined);
    const refreshBotsAfterDeletion = useCallback((): Promise<void> => {
        return listBots()
            .then((loadedBots) => {
                setBots(previousBots => keepIfSame(previousBots, loadedBots));

                if (!loadedBots.some(bot => bot.id === selectedBotIdRef.current)) {
                    setSelectedBotId(loadedBots[0]?.id);
                }
            })
            .catch(() => {
                setErrorText('Could not load your bots.');
            });
    }, []);
    // Checked before the state updates, so a fast second scroll cannot start a duplicate request.
    const olderLoadsInFlightRef = useRef(new Set<string>());
    const generationsRef = useRef<Record<string, number>>({});
    // Every pending-list request gets a number. A response older than the applied one is dropped.
    const listRequestCount = useRef(0);
    const appliedListRequest = useRef<Record<string, number>>({});

    // Ready chips only ever come from the server's list, so no local edit removes one.
    const loadPendingUploads = useCallback((botId: string): void => {
        listRequestCount.current += 1;
        const requestNumber = listRequestCount.current;

        listUploads(botId)
            .then((uploads) => {
                if (requestNumber < (appliedListRequest.current[botId] ?? 0)) {
                    return;
                }

                appliedListRequest.current[botId] = requestNumber;
                setAttachmentsByBot(previous => ({ ...previous, [botId]: mergeLoadedUploads(previous[botId] ?? [], uploads, botId) }));
                setErrorText(currentError => currentError === UPLOADS_LOAD_ERROR_TEXT ? undefined : currentError);
            })
            .catch(() => {
                if (requestNumber < (appliedListRequest.current[botId] ?? 0)) {
                    return;
                }

                setErrorText(UPLOADS_LOAD_ERROR_TEXT);
            });
    }, []);

    const messages = chatState.messages;
    const olderPaging = chatState.olderPaging;

    useLayoutEffect(() => {
        if (mascotHopRequest === undefined
            || mascotHopRequest.targetBotId !== selectedBotId
            || selectedChannelId !== undefined
            || startedMascotHopRequestIdRef.current === mascotHopRequest.requestId) {
            return;
        }

        const conversationElement = document.querySelector<HTMLElement>('.conversation');
        const targetMascot = conversationElement === null ? null : findConversationMascot(conversationElement);

        if (targetMascot === null) {
            return;
        }

        startedMascotHopRequestIdRef.current = mascotHopRequest.requestId;
        mascotHopRef.current = startMascotHop(mascotHopRequest.sourceMascot, targetMascot, mascotHopRequest.rowEdge);
    }, [mascotHopRequest, messages, selectedBotId, selectedChannelId]);

    useEffect(() => () => {
        mascotHopRef.current?.cancel();
    }, []);

    // A layout effect, so the ref matches the committed list before any later event or response reads it.
    useLayoutEffect(() => {
        messagesRef.current = messages;
    }, [messages]);

    // The tab opened by a tap on a sign-in choice, waiting for its link.
    const signInTabRef = useRef<SignInTab | undefined>(undefined);

    useEffect(() => {
        const signInTab = signInTabRef.current;

        if (signInTab !== undefined && settleSignInTab(signInTab, messages)) {
            signInTabRef.current = undefined;
        }
    }, [messages]);

    useEffect(() => {
        selectedBotIdRef.current = selectedBotId;
    }, [selectedBotId]);

    useEffect(() => {
        chatIdRef.current = chatId;
    }, [chatId]);

    useEffect(() => {
        selectedChannelIdRef.current = selectedChannelId;
    }, [selectedChannelId]);

    useEffect(() => {
        saveSeen(seenSequences);
    }, [seenSequences]);

    // The messages of every bot keep the list fresh: the preview shows the newest message and a closed chat shows as unread.
    useEffect(() => {
        let refreshTimer: ReturnType<typeof setTimeout> | undefined;
        const refreshBots = (): void => {
            clearTimeout(refreshTimer);
            refreshTimer = setTimeout(() => {
                listBots()
                    .then((loadedBots) => {
                        setBots(previousBots => keepIfSame(previousBots, loadedBots));

                        if (!loadedBots.some(bot => bot.id === selectedBotIdRef.current)) {
                            setSelectedBotId(loadedBots[0]?.id);
                        }
                    })
                    .catch(() => undefined);
            }, REFRESH_DELAY_MS);
        };
        const unsubscribe = subscribeToAllBotEvents((event: ChatEvent) => {
            if (event.type === 'message' || event.type === 'botDeleted') {
                refreshBots();
                setThreadRefreshKey(current => current + 1);
            }

            if (isChannelToolRow(event)) {
                setChannelListVersion(current => current + 1);
            }

            if (event.type === 'channel' && event.channelId === selectedChannelIdRef.current) {
                setChannelVersion(current => current + 1);
            }
        }, () => {
            refreshBots();
            setChannelListVersion(current => current + 1);
            setChannelVersion(current => current + 1);
        });

        return () => {
            clearTimeout(refreshTimer);
            unsubscribe();
        };
    }, []);

    useEffect(() => {
        listBots()
            .then((loadedBots) => {
                // A notification that opened a new window names its bot in the address.
                const target = readNotificationTarget(window.location.search);
                const targetBot = loadedBots.find(bot => bot.id === target?.botId);

                setBots(previousBots => keepIfSame(previousBots, loadedBots));
                setSelectedBotId(targetBot?.id ?? loadedBots[0]?.id);

                if (targetBot !== undefined) {
                    setFocusMessage(target?.messageId === undefined ? undefined : { id: target.messageId });
                }
            })
            .catch((error: unknown) => {
                // Without a session the owner signs in first, with a passkey or the setup link.
                if (error instanceof RequestFailedError && error.status === 401) {
                    setNeedsSignIn(true);

                    return;
                }

                setErrorText('Could not load your bots.');
            });
    }, []);

    // The channel list follows the ids of the bots, so a deleted bot's channels are dropped from the roster.
    // A bot changes channels with its tools, which bumps the version. A plain message costs no request.
    useEffect(() => {
        listChannels()
            .then((loadedChannels) => {
                setChannels(previousChannels => keepIfSame(previousChannels, loadedChannels));
            })
            .catch(() => {
                setErrorText('Could not load the groups.');
            });
    }, [botIdsKey, channelListVersion]);

    // The event stream bumps the version when a post lands or a round starts or ends, so each reply shows as it is posted.
    // A newer load replaces an older one, so a burst of events cannot show an old answer.
    useEffect(() => {
        if (selectedChannelId === undefined) {
            return;
        }

        let isCurrent = true;

        getChannel(selectedChannelId)
            .then((detail) => {
                if (isCurrent) {
                    setChannelDetail(previousDetail => keepIfSame(previousDetail, detail));
                }
            })
            .catch(() => {
                if (isCurrent) {
                    setErrorText('Could not load this group.');
                }
            });

        return () => {
            isCurrent = false;
        };
    }, [selectedChannelId, channelVersion]);

    const isChannelRoundActive = channelDetail !== undefined && channelDetail.id === selectedChannelId && channelDetail.hasActiveRound;

    // The address names the open bot. The service worker reads it, so a tab that shows a bot gets no notification about it.
    // A tab that shows a channel shows no bot chat, so it names none.
    useEffect(() => {
        if (selectedBotId === undefined) {
            return;
        }

        const address = new URL(window.location.href);

        if (selectedChannelId === undefined) {
            address.searchParams.set('bot', selectedBotId);
        } else {
            address.searchParams.delete('bot');
        }

        address.searchParams.delete('message');
        address.searchParams.delete('apps');
        address.searchParams.delete('app');
        // Keep history.state intact so back-button layers stored there are not wiped out.
        window.history.replaceState(window.history.state, '', address);
    }, [selectedBotId, selectedChannelId]);

    useEffect(() => {
        if (chatId === undefined) {
            return;
        }

        let isCurrent = true;
        // Deltas can arrive faster than the screen draws. They are joined and drawn once per frame,
        // so a fast stream does not render the whole chat for every few characters.
        let pendingDraftText = '';
        let pendingDraftBotId = '';
        let draftFrame: number | undefined;

        const cancelDraftFrame = (): void => {
            if (draftFrame !== undefined) {
                window.cancelAnimationFrame(draftFrame);
                draftFrame = undefined;
            }
        };

        const flushPendingDraft = (): void => {
            cancelDraftFrame();

            if (pendingDraftText === '') {
                return;
            }

            const deltaText = pendingDraftText;
            const deltaBotId = pendingDraftBotId;
            const knownSequences = messagesRef.current.map(message => message.sequence);
            const knownSequence = Math.max(0, ...knownSequences);

            const previousDraft = draftStore.get();
            const isNewDraft = previousDraft.botId !== deltaBotId;

            pendingDraftText = '';
            draftStore.set({
                botId: deltaBotId,
                text: (isNewDraft ? '' : previousDraft.text) + deltaText,
                afterSequence: isNewDraft ? knownSequence : previousDraft.afterSequence,
            });
        };

        // A stored message or a turn change ends the block. Its buffered text is part of that block, so it goes too.
        const dropPendingDraft = (): void => {
            cancelDraftFrame();
            pendingDraftText = '';
        };

        // Files waiting for the next message come back on connect and after every change to them.
        loadPendingUploads(chatId);

        // Runs on every stream connect, so messages missed during a dropout come back.
        const reloadMessages = (): void => {
            // The screen may be with the owner already, after a reload or a dropout. The panel opens only when the
            // holder changes to the owner, so reconnects and bot switches do not reopen a panel the owner closed.
            getScreenHolder()
                .then((holder) => {
                    const wasWithOwner = lastScreenHolderRef.current === 'person';

                    lastScreenHolderRef.current = holder;

                    if (isCurrent && holder === 'person' && !wasWithOwner) {
                        setScreenRequestId(current => current + 1);
                    }
                })
                .catch(() => undefined);

            const generation = nextGeneration(generationsRef.current, chatId);

            listMessages(chatId, { limit: MESSAGE_PAGE_SIZE })
                .then((loadedMessages) => {
                    // A newer reload started after this one, so this answer may be older than the list.
                    const isOutOfDate = currentGeneration(generationsRef.current, chatId) !== generation;

                    if (!isCurrent || isOutOfDate) {
                        return;
                    }

                    const replies = loadedMessages.filter(message => message.role === 'assistant' && message.body.kind === 'text');

                    // The check below must see every delta that came before this answer.
                    flushPendingDraft();

                    // A reply stored after the draft started means the draft is already written, as a message event would.
                    const shownDraft = draftStore.get();
                    const hasNewerReply = replies.some(reply => reply.sequence > shownDraft.afterSequence);

                    if (shownDraft.botId === chatId && hasNewerReply) {
                        draftStore.set(EMPTY_DRAFT);
                    }

                    const loadedSequences = loadedMessages.map(message => message.sequence);
                    const newestLoadedSequence = Math.max(0, ...loadedSequences);
                    const oldestLoadedSequence = Math.min(newestLoadedSequence, ...loadedSequences);
                    const loadedIdList = loadedMessages.map(message => message.id);
                    const loadedIds = new Set(loadedIdList);

                    // The newest page replaces what was held for this bot. Messages newer than that page are kept,
                    // since they arrived over the stream during the request. Local messages inside the page range,
                    // such as the setup echo, are never stored, so they are kept too. Older pages loaded before are dropped,
                    // and the reader can page back to them. hasMore follows the page length. A load in progress keeps its flag.
                    setChatState((previousState) => {
                        const keptMessages = previousState.messages
                            .filter((message) => {
                                const isNewer = message.sequence > newestLoadedSequence;
                                const isLocalInRange = !loadedIds.has(message.id) && message.sequence >= oldestLoadedSequence;

                                return message.botId !== chatId || isNewer || isLocalInRange;
                            });
                        const previousPaging = previousState.olderPaging[chatId];

                        return {
                            messages: mergeMessages(keptMessages, loadedMessages),
                            olderPaging: {
                                ...previousState.olderPaging,
                                [chatId]: {
                                    hasMore: loadedMessages.length === MESSAGE_PAGE_SIZE,
                                    isLoading: previousPaging?.isLoading === true,
                                },
                            },
                        };
                    });
                    setErrorText(currentError => (currentError === CONVERSATION_LOAD_ERROR_TEXT ? undefined : currentError));
                })
                .catch(() => {
                    setErrorText(CONVERSATION_LOAD_ERROR_TEXT);
                });
        };

        const unsubscribe = subscribeToEvents(chatId, (event: ChatEvent) => {
            if (event.type === 'textDelta') {
                if (pendingDraftText !== '' && pendingDraftBotId !== event.botId) {
                    flushPendingDraft();
                }

                pendingDraftBotId = event.botId;
                pendingDraftText += event.text;
                draftFrame ??= window.requestAnimationFrame(() => {
                    draftFrame = undefined;
                    flushPendingDraft();
                });

                return;
            }

            if (event.type === 'webhookUrl') {
                // A list, so a second webhook made in the same turn does not hide the first URL.
                setWebhookUrls(current => [...current, event]);

                return;
            }

            if (event.type === 'personCredentials') {
                setPersonCredentials(current => [...current.filter(notice => notice.name !== event.name), event]);

                return;
            }

            // The bot asked for the screen or opened its browser, so the Screen panel opens for the owner.
            if (event.type === 'screen') {
                if (event.keepsOpen === true) {
                    setScreenWatchId(current => current + 1);
                } else {
                    setScreenRequestId(current => current + 1);
                }

                return;
            }

            // A deleted bot leaves the list and moves the selection to the first one that remains.
            if (event.type === 'botDeleted') {
                void refreshBotsAfterDeletion();

                return;
            }

            // A tool has started. Its row is stored only when it finishes, so the bubble is the only sign until then.
            if (event.type === 'toolStarted') {
                setActiveTool({ botId: event.botId, toolName: event.toolName });

                return;
            }

            // A check-in found nothing for the owner, so the server deleted its messages.
            if (event.type === 'messagesRemoved') {
                setChatState(previousState => ({
                    ...previousState,
                    messages: removeMessages(previousState.messages, event.messageIds),
                }));

                return;
            }

            // A stored message ends the block being written, so its draft goes away.
            if (event.type === 'message') {
                dropPendingDraft();
                draftStore.set(EMPTY_DRAFT);

                setActiveTool(current => (current?.botId === event.message.botId ? undefined : current));

                setChatState(previousState => ({
                    ...previousState,
                    messages: upsertLiveMessage(previousState.messages, event.message),
                }));

                // A reply that arrives while the tab is in the background marks the tab icon until the owner looks.
                if (event.message.role === 'assistant' && event.message.body.kind !== 'toolActivity' && document.hidden) {
                    setHasUnreadReply(true);
                }

                return;
            }

            // Only the stream of all bots carries this one.
            if (event.type === 'channel') {
                return;
            }

            setBackgroundWork({
                botId: event.botId,
                tasks: event.backgroundTasks ?? [],
                taskItems: event.backgroundTaskItems ?? [],
                subagents: event.subagents ?? [],
                contextUsage: event.contextUsage,
            });

            // Only the work beside the reply changed, so the draft and the running state stay.
            if (event.isSameReply === true) {
                return;
            }

            dropPendingDraft();
            draftStore.set(EMPTY_DRAFT);
            setActiveTool(current => (current?.botId === event.botId ? undefined : current));
            const wasRunning = runningBotIdRef.current === event.botId;
            const wasStopped = stoppedBotIdRef.current === event.botId;

            runningBotIdRef.current = event.isRunning ? event.botId : undefined;
            setRunningBotId(event.isRunning ? event.botId : undefined);

            if (!event.isRunning) {
                stoppedBotIdRef.current = undefined;
            }

            // Only a turn that was running and has now ended gets the done face. A status on connect does not.
            // A turn the owner stopped gets none either.
            if (!event.isRunning && wasRunning && !wasStopped) {
                setFinishedTurn({ botId: event.botId });
            }

            // A finished turn may have put files back in the queue, and may have renamed the bot.
            if (!event.isRunning) {
                loadPendingUploads(chatId);
                setThreadRefreshKey(current => current + 1);
                setChannelListVersion(current => current + 1);

                listBots()
                    .then((loadedBots) => {
                        setBots(previousBots => keepIfSame(previousBots, loadedBots));

                        // The bot may have deleted itself in this turn. Then the selection moves to the first bot left.
                        const isSelectedGone = !loadedBots.some(bot => bot.id === selectedBotIdRef.current);

                        if (isSelectedGone) {
                            setSelectedBotId(loadedBots[0]?.id);
                        }
                    })
                    .catch(() => {
                        setErrorText('Could not load your bots.');
                    });
            }
        }, reloadMessages);

        return () => {
            isCurrent = false;
            // The waiting text belongs to the bot that is left, so it is written to its draft and not lost.
            flushPendingDraft();
            unsubscribe();
        };
    }, [chatId, loadPendingUploads, refreshBotsAfterDeletion, draftStore]);

    const showMessageResult = useCallback((resultPromise: Promise<ChatMessage>): void => {
        resultPromise
            .then((savedMessage) => {
                setErrorText(undefined);
                setChatState(previousState => ({
                    ...previousState,
                    messages: upsertLiveMessage(previousState.messages, savedMessage),
                }));
            })
            .catch((error: unknown) => {
                const serverMessage = error instanceof RequestFailedError ? error.serverMessage : undefined;

                setErrorText(serverMessage ?? 'The request failed. Try again.');
            });
    }, []);

    useEffect(() => {
        let isCurrent = true;

        getHubContext()
            .then((context) => {
                if (isCurrent) {
                    setHubRole(context.role);
                    // In a shared group the bot list shows the person who uses it, not the group.
                    setPersonName(context.actingName ?? context.personName);
                    setGroupRole(context.groupRole);
                }

                // A hub that cannot list groups leaves the list without them. The role above stays.
                if (context.role === 'owner' || context.role === 'member') {
                    listMyGroups()
                        .then((groups) => {
                            if (isCurrent) {
                                setSharedGroups(groups);
                            }
                        })
                        .catch(() => undefined);
                }
            })
            .catch(() => {
                if (isCurrent) {
                    setHubRole('standalone');
                    setPersonName(undefined);
                }
            });

        return () => {
            isCurrent = false;
        };
    }, []);

    function updateOlderPaging(botId: string, changes: Partial<OlderPagingState>): void {
        setChatState(previousState => ({
            ...previousState,
            olderPaging: withPaging(previousState.olderPaging, botId, changes),
        }));
    }

    // Loads the page before the oldest message on screen. The result is merged by sequence,
    // so a page that overlaps the current list adds nothing twice.
    // Each bot keeps its own paging state. A failed load keeps hasMore, so the next scroll to the top retries it.
    function handleLoadOlder(): void {
        if (chatId === undefined || olderLoadsInFlightRef.current.has(chatId)) {
            return;
        }

        const botSequences = messagesRef.current
            .filter(message => message.botId === chatId)
            .map(message => message.sequence);

        if (botSequences.length === 0) {
            return;
        }

        const oldestSequence = Math.min(...botSequences);
        const loadingBotId = chatId;
        const generation = currentGeneration(generationsRef.current, loadingBotId);

        olderLoadsInFlightRef.current.add(loadingBotId);
        updateOlderPaging(loadingBotId, { isLoading: true });

        const olderPromise = listMessages(loadingBotId, { beforeSequence: oldestSequence, limit: MESSAGE_PAGE_SIZE });

        olderPromise
            .then((olderMessages) => {
                olderLoadsInFlightRef.current.delete(loadingBotId);

                // A page is dropped when a reload started after it, or when its bot is no longer selected.
                // The list has moved when its oldest message is no longer the one requested, which is checked
                // inside the updater, against the state being updated. A dropped page never changes hasMore.
                const isOutOfDate = currentGeneration(generationsRef.current, loadingBotId) !== generation;

                setChatState((previousState) => {
                    const isListMoved = lowestSequenceOf(previousState.messages, loadingBotId) !== oldestSequence;
                    const isDropped = isOutOfDate || isListMoved || chatIdRef.current !== loadingBotId;

                    if (isDropped) {
                        return {
                            ...previousState,
                            olderPaging: withPaging(previousState.olderPaging, loadingBotId, { isLoading: false }),
                        };
                    }

                    return {
                        messages: mergeMessages(previousState.messages, olderMessages),
                        olderPaging: withPaging(previousState.olderPaging, loadingBotId, {
                            hasMore: olderMessages.length === MESSAGE_PAGE_SIZE,
                            isLoading: false,
                        }),
                    };
                });
                setErrorText(previousError => (previousError === OLDER_ERROR_TEXT ? undefined : previousError));
            })
            .catch(() => {
                olderLoadsInFlightRef.current.delete(loadingBotId);
                updateOlderPaging(loadingBotId, { isLoading: false });

                if (chatIdRef.current === loadingBotId) {
                    setErrorText(OLDER_ERROR_TEXT);
                }
            });
    }

    // Opens one of the chats of the open bot. Its own chat is stored as no thread.
    function handleSelectChat(selectedChatId: string): void {
        if (selectedBotId === undefined) {
            return;
        }

        setThreadByBot(previous => ({ ...previous, [selectedBotId]: selectedChatId }));
    }

    function handleSelectBot(
        botId: string,
        sourceMascot: HTMLElement | null = null,
        rowEdge?: MascotHopPoint,
    ): void {
        mascotHopRef.current?.cancel();
        mascotHopRef.current = undefined;

        const isOtherChat = botId !== selectedBotId || selectedChannelId !== undefined;
        let pendingHop: MascotHopRequest | undefined;

        if (isOtherChat && sourceMascot !== null && rowEdge !== undefined) {
            mascotHopRequestIdRef.current += 1;
            pendingHop = { requestId: mascotHopRequestIdRef.current, targetBotId: botId, sourceMascot, rowEdge };
        }

        // The list closes and the row lights up at once. The new chat renders behind them, without holding up that frame.
        setIsBotListOpen(false);
        startTransition(() => {
            highlightBot(botId);
            setMascotHopRequest(pendingHop);
            // The older-load error belongs to the bot it was for, so another bot starts clean.
            setErrorText(previousError => (previousError === OLDER_ERROR_TEXT ? undefined : previousError));
            setSelectedChannelId(undefined);
            setSelectedBotId(botId);
            setIsPeopleOpen(false);
            setIsAccountOpen(false);
            setIsBotProfileOpen(false);
        });
    }

    // The new name shows in the list and in the header at once. A refusal comes back as text for the field to show.
    function handleRenameBot(botId: string, name: string): Promise<string | undefined> {
        return renameBot(botId, name)
            .then((renamed) => {
                setBots(previousBots => previousBots.map(bot => (bot.id === renamed.id ? { ...bot, name: renamed.name } : bot)));

                return undefined;
            })
            .catch((error: unknown) => {
                const serverMessage = error instanceof RequestFailedError ? error.serverMessage : undefined;

                return serverMessage ?? 'The name could not be changed.';
            });
    }

    function handleChangeMascot(botId: string, mascot: MascotLook): Promise<string | undefined> {
        return changeBotMascot(botId, mascot)
            .then((changed) => {
                setBots(previousBots => previousBots.map(bot => (bot.id === changed.id ? { ...bot, mascotColor: changed.mascotColor, mascotShape: changed.mascotShape, mascotEyes: changed.mascotEyes, mascotWeather: changed.mascotWeather, mascotBolt: changed.mascotBolt } : bot)));

                return undefined;
            })
            .catch(() => 'The look could not be changed.');
    }

    function handleDeleteBot(botId: string): Promise<string | undefined> {
        return deleteBot(botId)
            .then(async () => {
                await refreshBotsAfterDeletion();

                return undefined;
            })
            .catch((error: unknown) => {
                const serverMessage = error instanceof RequestFailedError ? error.serverMessage : undefined;

                return serverMessage ?? 'The bot could not be deleted.';
            });
    }

    function handleSelectChannel(channelId: string): void {
        mascotHopRef.current?.cancel();
        mascotHopRef.current = undefined;
        setMascotHopRequest(undefined);
        setChannelDetail(undefined);
        setSelectedChannelId(channelId);
        setIsPeopleOpen(false);
        setIsAccountOpen(false);
        setIsBotProfileOpen(false);
        setIsBotListOpen(false);
    }

    // The owner's post is stored in the channel. The view reloads so the post shows with its stored author.
    function handlePostToChannel(text: string): void {
        if (selectedChannelId === undefined) {
            return;
        }

        postChannelMessage(selectedChannelId, text)
            .then(() => {
                setChannelVersion(current => current + 1);
            })
            .catch(() => {
                setErrorText('Could not post to the group.');
            });
    }

    // Stop ends the whole round of the channel. The view reloads so the stop note and the dropped replies show.
    function handleStopChannel(): void {
        if (selectedChannelId === undefined || channelDetail?.hasActiveRound !== true) {
            return;
        }

        setPendingStop({
            kind: 'channel',
            channelId: selectedChannelId,
            channelName: channelDetail.name,
        });
    }

    function readRefusal(error: unknown): string {
        const serverMessage = error instanceof RequestFailedError ? error.serverMessage : undefined;

        return serverMessage ?? 'The group could not be saved.';
    }

    // Answers why the group was refused, or nothing. A new group opens at once.
    function handleSaveGroup(settings: ChannelSettings): Promise<string | undefined> {
        const groupId = groupDialog === 'edit' ? selectedChannelId : undefined;
        const saving = groupId === undefined ? createChannel(settings) : updateChannel(groupId, settings);

        return saving
            .then((saved) => {
                setChannelListVersion(current => current + 1);
                setChannelVersion(current => current + 1);

                if (groupId === undefined) {
                    handleSelectChannel(saved.id);
                }

                return undefined;
            })
            .catch(readRefusal);
    }

    function handleDeleteGroup(): Promise<string | undefined> {
        if (selectedChannelId === undefined) {
            return Promise.resolve(undefined);
        }

        return deleteChannel(selectedChannelId)
            .then(() => {
                setSelectedChannelId(undefined);
                setChannelDetail(undefined);
                setChannelListVersion(current => current + 1);

                return undefined;
            })
            .catch(readRefusal);
    }

    // The new bot's chat opens at once. Its question about its name and job is the first message there.
    function handleNewBot(): void {
        createBot()
            .then((newBot) => {
                setBots(previousBots => [...previousBots, newBot]);
                handleSelectBot(newBot.id);
            })
            .catch(() => {
                setErrorText('Could not create a bot.');
            });
    }

    // A tapped notification brings the app to the front, and the service worker says which bot and message to show.
    function handleNotificationOpen(target: NotificationTarget): void {
        if (!bots.some(bot => bot.id === target.botId)) {
            return;
        }

        handleSelectBot(target.botId);
        setFocusMessage(target.messageId === undefined ? undefined : { id: target.messageId });
    }

    useNotificationOpen(handleNotificationOpen);

    // A search hit opens its chat at the message. Opening another bot reloads its chat, which drops older pages, so its
    // paging is forgotten here and the view holds the jump until that reload ends.
    function handleOpenSearchHit(hit: MessageSearchHit): void {
        if (hit.botId !== selectedBotId) {
            setChatState(previousState => ({ ...previousState, olderPaging: { ...previousState.olderPaging, [hit.botId]: undefined } }));
        }

        setIsConnectAppsOpen(false);
        handleSelectBot(hit.botId);
        setFocusMessage({ id: hit.messageId, sequence: hit.sequence });
    }

    const nextAttachmentNumber = useRef(0);

    function updateAttachments(botId: string, update: (chips: DraftAttachment[]) => DraftAttachment[]): void {
        setAttachmentsByBot(previous => ({ ...previous, [botId]: update(previous[botId] ?? []) }));
    }

    function handleSend(text: string): void {
        if (chatId === undefined) {
            return;
        }

        const sentBotId = chatId;
        const wasRunning = runningBotId === sentBotId;

        setRunningBotId(sentBotId);
        const sendPromise = sendMessage(sentBotId, text);

        // The server empties its queue when it accepts the message. The list after that shows it.
        sendPromise.then(() => {
            loadPendingUploads(sentBotId);
        }, () => undefined);

        // A failed send never starts a turn. It clears the running state only when no turn ran before it.
        sendPromise.catch(() => {
            if (!wasRunning) {
                setRunningBotId(undefined);
            }
        });
        const resultPromise = sendPromise.then((message) => {
            if (message.role === 'assistant') {
                // Setup input stays in this browser view and is never saved on the server.
                setChatState((previousState) => {
                    const withInput = text.trim() === ''
                        ? previousState.messages
                        : upsertMessage(previousState.messages, {
                                id: crypto.randomUUID(),
                                botId: chatId,
                                role: 'user',
                                createdAt: Date.now(),
                                sequence: message.sequence - 0.5,
                                body: { kind: 'text', text },
                            });
                    const withReminder = upsertMessage(withInput, message);

                    return {
                        ...previousState,
                        messages: withReminder.sort((first, second) => first.sequence - second.sequence),
                    };
                });
                setRunningBotId(undefined);
            }

            return message;
        });

        showMessageResult(resultPromise);
    }
    function handleStop(): void {
        if (chatId === undefined) {
            return;
        }

        const currentWork = backgroundWork?.botId === chatId ? backgroundWork : undefined;
        const hasBgWork = currentWork !== undefined && (
            currentWork.tasks.length > 0
            || currentWork.taskItems.length > 0
            || currentWork.subagents.some(subagent => subagent.isInBackground)
        );
        const botName = bots.find(bot => bot.id === selectedBotId)?.name ?? '';

        setPendingStop({ kind: 'turn', chatId, botName, hasBackgroundWork: hasBgWork });
    }

    function handleStopBackgroundWork(): void {
        if (chatId === undefined) {
            return;
        }

        const currentWork = backgroundWork?.botId === chatId ? backgroundWork : undefined;

        setPendingStop({ kind: 'background', chatId, summary: describeBackgroundSummary(currentWork) });
    }

    function handleStopTask(target: StopTaskTarget): void {
        if (chatId === undefined) {
            return;
        }

        setPendingStop({
            kind: 'task',
            chatId,
            taskId: target.id,
            description: target.description,
            itemKind: target.kind,
        });
    }

    function executeConfirmedStop(confirmed: PendingStop): void {
        setPendingStop(undefined);

        switch (confirmed.kind) {
            case 'turn': {
                stoppedBotIdRef.current = confirmed.chatId;

                const stopPromise = stopTurn(confirmed.chatId);

                stopPromise.catch(() => {
                    stoppedBotIdRef.current = undefined;
                    setErrorText('Could not stop the bot.');
                });

                return;
            }
            case 'background':
                stoppedBotIdRef.current = confirmed.chatId;
                stopTurn(confirmed.chatId, true)
                    .catch(() => {
                        stoppedBotIdRef.current = undefined;
                        setErrorText('Could not stop the background work.');
                    });

                return;
            case 'task':
                stopTask(confirmed.chatId, confirmed.taskId)
                    .catch(() => {
                        setErrorText(`Could not stop ${confirmed.description}.`);
                    });

                return;
            case 'channel':
                stopChannel(confirmed.channelId)
                    .then(() => {
                        setChannelVersion(current => current + 1);
                    })
                    .catch(() => {
                        setErrorText('Could not stop the group.');
                    });
        }
    }

    function handleAttach(files: File[]): void {
        if (chatId === undefined || files.length === 0) {
            return;
        }

        const botId = chatId;
        const newChips = files.map((file) => {
            nextAttachmentNumber.current += 1;

            return { id: `upload-${String(nextAttachmentNumber.current)}`, name: file.name, status: 'uploading' as const };
        });
        const newIds = newChips.map(chip => chip.id);

        updateAttachments(botId, chips => [...chips, ...newChips]);

        const uploadPromise = uploadAttachments(botId, files);

        uploadPromise.then(() => {
            updateAttachments(botId, chips => chips.filter(chip => !newIds.includes(chip.id)));
            loadPendingUploads(botId);
        }, (error: unknown) => {
            updateAttachments(botId, chips => chips.filter(chip => !newIds.includes(chip.id)));

            // The server says why it refused the files, such as the size or the file count.
            const serverMessage = error instanceof RequestFailedError ? error.serverMessage : undefined;

            setErrorText(serverMessage ?? 'Could not upload the files.');
            // A lost response can hide files the server did queue, so the server list decides.
            loadPendingUploads(botId);
        });
    }

    function handleRemoveAttachment(attachmentId: string): void {
        if (chatId === undefined) {
            return;
        }

        const botId = chatId;
        const removePromise = removeUpload(botId, attachmentId);

        removePromise.then(() => {
            loadPendingUploads(botId);
        }, () => {
            setErrorText('Could not remove the file.');
            loadPendingUploads(botId);
        });
    }

    // One object per bot, so the memoized messages do not render again on every streamed delta.
    const messageActions = useMemo((): MessageActions => ({
        onChoose: (messageId, choiceId) => {
            if (chatId === undefined) {
                return Promise.resolve();
            }

            const card = messagesRef.current.find(message => message.id === messageId);
            const isNotificationTap = card?.body.kind === 'choice' && card.body.isNotificationOptIn === true && choiceId === ENABLE_NOTIFICATIONS_CHOICE_ID;

            const isNotificationOffTap = card?.body.kind === 'choice' && card.body.isNotificationOptOut === true && choiceId === DISABLE_NOTIFICATIONS_CHOICE_ID;

            if (isNotificationOffTap) {
                // This browser forgets its subscription first. The card closes only when that worked.
                const botId = chatId;
                const disablePromise = disablePushNotifications();

                return disablePromise
                    .then(() => {
                        setErrorText(undefined);
                        const choicePromise = submitChoice(botId, messageId, choiceId);

                        showMessageResult(choicePromise);

                        return undefined;
                    })
                    .catch((error: unknown) => {
                        const serverMessage = error instanceof RequestFailedError ? error.serverMessage : undefined;

                        setErrorText(serverMessage ?? 'Could not turn off notifications. Try again.');
                    });
            }

            if (isNotificationTap) {
                // The browser asks for permission only inside the tap, so this starts now. The card closes only when it worked.
                const botId = chatId;
                const enablePromise = enablePushNotifications();

                return enablePromise
                    .then((result) => {
                        if (result !== 'enabled') {
                            const problemText = describePushResult(result);

                            setErrorText(problemText);

                            return undefined;
                        }

                        setErrorText(undefined);
                        const choicePromise = submitChoice(botId, messageId, choiceId);

                        showMessageResult(choicePromise);

                        return undefined;
                    })
                    .catch((error: unknown) => {
                        const serverMessage = error instanceof RequestFailedError ? error.serverMessage : undefined;

                        setErrorText(serverMessage ?? 'Could not turn on notifications. Try again.');
                    });
            }

            const isPasskeyAddTap = card?.body.kind === 'choice' && card.body.isPasskeyAdd === true && choiceId === ADD_PASSKEY_CHOICE_ID;
            const removedPasskeyId = card?.body.kind === 'choice' && choiceId === REMOVE_PASSKEY_CHOICE_ID ? card.body.removesPasskeyId : undefined;

            if (isPasskeyAddTap || removedPasskeyId !== undefined) {
                // The browser makes or removes the passkey inside the tap. The card closes only when that worked.
                const botId = chatId;
                const actionPromise = removedPasskeyId === undefined
                    ? addPasskey()
                    : removePasskey(removedPasskeyId)
                            .then(isRemoved => (isRemoved ? 'done' as const : 'failed' as const), () => 'failed' as const);

                return actionPromise.then((result) => {
                    if (result !== 'done') {
                        const problemText = describePasskeyResult(result);

                        setErrorText(problemText);

                        return;
                    }

                    setErrorText(undefined);
                    const choicePromise = submitChoice(botId, messageId, choiceId);

                    showMessageResult(choicePromise);
                });
            }

            const option = card?.body.kind === 'choice' ? card.body.options.find(choice => choice.id === choiceId) : undefined;

            if (option?.opensLink === true) {
                const lastSequence = messagesRef.current.at(-1)?.sequence ?? 0;
                const signInTab = openSignInTab(lastSequence);

                signInTabRef.current?.tab.close();
                signInTabRef.current = signInTab;
                setTimeout(() => {
                    if (signInTabRef.current === signInTab) {
                        signInTab?.tab.close();
                        signInTabRef.current = undefined;
                    }
                }, SIGN_IN_TAB_WAIT_MS);
            }

            const choicePromise = submitChoice(chatId, messageId, choiceId);

            showMessageResult(choicePromise);

            return choicePromise.then(() => undefined, () => undefined);
        },
        onSubmitCode: (messageId, code) => {
            if (chatId === undefined) {
                return;
            }

            const codePromise = submitCode(chatId, messageId, code);

            showMessageResult(codePromise);
        },
        // Settles when the server answered, so the form can show that the key is being checked.
        onSubmitSecret: (messageId, value) => {
            if (chatId === undefined) {
                return Promise.resolve();
            }

            const secretPromise = submitSecret(chatId, messageId, value);

            showMessageResult(secretPromise);

            return secretPromise.then(() => undefined, () => undefined);
        },
        onOpenScreen: () => {
            setScreenRequestId(current => current + 1);
        },
    }), [chatId, showMessageResult]);

    const selectedBot = bots.find(bot => bot.id === selectedBotId);

    // Stable, because a new function restarts the swipe listeners and loses a drag in progress.
    const loadCommands = useCallback(() => (selectedBotId === undefined ? Promise.resolve([]) : listSlashCommands(selectedBotId)), [selectedBotId]);
    const setIsBotDetailsOpen = useCallback((isOpen: boolean) => {
        if (isOpen) {
            setIsBotListOpen(false);
            setIsConnectAppsOpen(false);
            setIsAccountOpen(false);
            setIsPeopleOpen(false);
        }

        setIsBotProfileOpen(isOpen);
    }, []);

    const openAccountPanel = useCallback(() => {
        setIsBotListOpen(false);
        setIsConnectAppsOpen(false);
        setIsPeopleOpen(false);
        setIsBotProfileOpen(false);
        setIsAccountOpen(true);
    }, []);
    const closeAccountToBotList = useCallback(() => {
        setIsAccountOpen(false);
        setIsBotListOpen(true);
    }, []);
    const isTopLevelAccountOpen = isAccountOpen
        && !isActionLogOpen
        && !isAppUpdateOpen
        && !isUsageOpen
        && !isPeopleOpen
        && !isConnectAppsOpen
        && !isMemorySettingsOpen
        && !isMemoryBackupsOpen
        && !isVoiceSettingsOpen;

    useSwipeMenu({
        isListOpen: isBotListOpen,
        setIsListOpen: setIsBotListOpen,
        isDetailsOpen: isBotProfileOpen,
        setIsDetailsOpen: setIsBotDetailsOpen,
        canOpenDetails: selectedBot !== undefined && selectedChannelId === undefined && !isPeopleOpen && !isAccountOpen && !isConnectAppsOpen,
        onOpenAccount: openAccountPanel,
        isAccountOpen: isTopLevelAccountOpen,
        onCloseAccountToList: closeAccountToBotList,
    });

    const visibleMessages = useMemo(() => {
        const selectedMessages = messages.filter(message => message.botId === chatId);

        return withoutToolRows(selectedMessages);
    }, [messages, chatId]);
    const activeToolName = activeTool?.botId === chatId ? activeTool?.toolName : undefined;
    const isRunning = chatId !== undefined && runningBotId === chatId;
    const activePendingStop = pendingStop !== undefined && isPendingStopStillActive(pendingStop, {
        chatId,
        isRunning,
        backgroundWork,
        selectedChannelId,
        hasActiveChannelRound: channelDetail?.hasActiveRound === true,
    })
        ? pendingStop
        : undefined;

    if (pendingStop !== undefined && activePendingStop === undefined) {
        setPendingStop(undefined);
    }

    const pendingStopCopy = activePendingStop === undefined ? undefined : describePendingStop(activePendingStop);
    const isJustFinished = chatId !== undefined && finishedTurn?.botId === chatId;
    const liveMascotState = deriveMascotState({ isRunning, isOwnerTyping, isJustFinished, messages: visibleMessages });
    const selectedPaging = chatId === undefined ? undefined : olderPaging[chatId];
    const hasOlderMessages = selectedPaging?.hasMore === true;
    const isLoadingOlder = selectedPaging?.isLoading === true;
    const lowestLoadedSequence = chatId === undefined ? Infinity : lowestSequenceOf(messages, chatId);
    const oldestLoadedSequence = Number.isFinite(lowestLoadedSequence) ? lowestLoadedSequence : undefined;

    const botAttachments = chatId === undefined ? [] : (attachmentsByBot[chatId] ?? []);
    const isUploading = botAttachments.some(attachment => attachment.status === 'uploading');
    const uploadsByBot = Object.values(attachmentsByBot);
    const isAnyUploadInProgress = uploadsByBot
        .some(attachments => attachments.some(attachment => attachment.status === 'uploading'));
    const isAppBusy = runningBotId !== undefined || isOwnerTyping || isAnyUploadInProgress || isChannelRoundActive;
    const { isUpdateReady, canApplyUpdate, applyUpdate, dismissUpdate } = useAppUpdate(isAppBusy);
    const pullToRefresh = usePullToRefresh();
    const botWebhookUrls = webhookUrls.filter(notice => notice.botId === selectedBotId);
    const botPersonCredentials = personCredentials.filter(notice => notice.botId === selectedBotId);
    // A message in a bot's chat can start with another bot or with a group that is not isolated, whose manager takes it.
    const otherBotNames = bots
        .filter(bot => bot.id !== selectedBotId)
        .map(bot => bot.name);
    const openGroupNames = channels
        .filter(channel => !channel.isIsolated)
        .map(channel => channel.name);
    const mentionNames = [...otherBotNames, ...openGroupNames];

    if (needsSignIn) {
        return <SignInScreen />;
    }

    return (
        <div className="app">
            <PullIndicator distance={pullToRefresh.distance} isRefreshing={pullToRefresh.isRefreshing} />
            {groupDialog === undefined
                ? null
                : (
                        <GroupDialog
                            bots={bots}
                            group={groupDialog === 'edit' && channelDetail?.id === selectedChannelId ? channelDetail : undefined}
                            onSave={handleSaveGroup}
                            onDelete={groupDialog === 'edit' ? handleDeleteGroup : undefined}
                            onClose={() => {
                                setGroupDialog(undefined);
                            }}
                        />
                    )}
            <BotList
                sharedGroups={sharedGroups}
                bots={botsWithUnread}
                selectedBotId={highlightedBotId}
                selectedMascotState={liveMascotState}
                channels={channels}
                selectedChannelId={selectedChannelId}
                isOpen={isBotListOpen}
                onSelectBot={handleSelectBot}
                onSelectChannel={handleSelectChannel}
                onNewBot={handleNewBot}
                // The list stays open under the dialog, so a cancel goes back to it. A saved group opens its chat.
                onNewGroup={() => {
                    setGroupDialog('new');
                }}
                onRenameBot={handleRenameBot}
                onDeleteBot={handleDeleteBot}
                onOpenSearchHit={handleOpenSearchHit}
                personName={personName}
                onConnectApps={() => {
                    setIsBotListOpen(false);
                    setIsPeopleOpen(false);
                    setIsAccountOpen(false);
                    setIsBotProfileOpen(false);
                    setIsConnectAppsOpen(true);
                }}
                onAccount={() => {
                    setIsBotListOpen(false);
                    setIsConnectAppsOpen(false);
                    setIsPeopleOpen(false);
                    setIsBotProfileOpen(false);
                    setIsAccountOpen(true);
                }}
                onPeople={() => {
                    setIsBotListOpen(false);
                    setIsConnectAppsOpen(false);
                    setIsAccountOpen(false);
                    setIsBotProfileOpen(false);
                    setIsPeopleOpen(true);
                }}
            />
            {isBotListOpen
                ? (
                        <button
                            type="button"
                            className="scrim"
                            aria-label="Close bot list"
                            onClick={() => {
                                setIsBotListOpen(false);
                            }}
                        />
                    )
                : null}
            <main className="main-column">
                {errorText === undefined
                    ? null
                    : (
                            <div className="error-banner" role="alert">
                                <span>{errorText}</span>
                                <button
                                    type="button"
                                    className="error-banner-dismiss"
                                    aria-label="Dismiss error"
                                    onClick={() => {
                                        setErrorText(undefined);
                                    }}
                                >
                                    ×
                                </button>
                            </div>
                        )}
                {isUpdateReady ? <UpdateBanner canApplyUpdate={canApplyUpdate} onApply={applyUpdate} onDismiss={dismissUpdate} /> : null}
                {/* One page shows at a time. A page opened from another one, such as Connected apps from the bot
                    profile, shows above it, and closing it shows that page again. */}
                {isConnectAppsOpen
                    ? (
                            <ConnectAppsPanel
                                selectedBotId={selectedBotId}
                                notice={appReturn === undefined ? undefined : describeAppReturn(appReturn)}
                                onClose={() => {
                                    setIsConnectAppsOpen(false);
                                }}
                            />
                        )
                    : null}
                {isActionLogOpen && isAccountOpen
                    ? (
                            <ActionLogPanel
                                bots={bots}
                                onClose={() => {
                                    setIsActionLogOpen(false);
                                }}
                            />
                        )
                    : null}
                {isMemoryBackupsOpen && isAccountOpen
                    ? (
                            <MemoryBackupPanel
                                onOpenConnectApps={() => {
                                    setIsMemoryBackupsOpen(false);
                                    setIsAccountOpen(false);
                                    setIsConnectAppsOpen(true);
                                }}
                                onClose={() => {
                                    setIsMemoryBackupsOpen(false);
                                }}
                            />
                        )
                    : null}
                {isMemorySettingsOpen && isAccountOpen
                    ? (
                            <MemorySettingsPanel
                                onClose={() => {
                                    setIsMemorySettingsOpen(false);
                                }}
                            />
                        )
                    : null}
                {isVoiceSettingsOpen && isAccountOpen
                    ? (
                            <VoiceSettingsPanel
                                onClose={() => {
                                    setIsVoiceSettingsOpen(false);
                                }}
                            />
                        )
                    : null}
                {isAppUpdateOpen && isAccountOpen
                    ? (
                            <AppUpdatePanel
                                onClose={() => {
                                    setIsAppUpdateOpen(false);
                                }}
                            />
                        )
                    : null}
                {isUsageOpen && isAccountOpen && (hubRole === 'owner' || hubRole === 'member')
                    ? (
                            <UsagePanel
                                isOwner={hubRole === 'owner'}
                                onClose={() => {
                                    setIsUsageOpen(false);
                                }}
                            />
                        )
                    : null}
                {isAccountOpen && !isActionLogOpen && !isMemoryBackupsOpen && !isMemorySettingsOpen && !isVoiceSettingsOpen && !isAppUpdateOpen && !isUsageOpen && !isPeopleOpen && !isConnectAppsOpen
                    ? (
                            <AccountPanel
                                isHub={hubRole !== 'standalone'}
                                personName={personName}
                                peopleTitle={hubRole === 'group' ? 'Members' : 'People'}
                                personRole={groupRole === undefined ? (hubRole === 'member' ? 'Member' : 'Owner') : GROUP_ROLE_LABELS[groupRole]}
                                onPeople={() => {
                                    setIsBotListOpen(false);
                                    setIsPeopleOpen(true);
                                }}
                                onActionLog={() => {
                                    setIsActionLogOpen(true);
                                }}
                                onMemoryBackups={() => {
                                    setIsMemoryBackupsOpen(true);
                                }}
                                onMemorySettings={() => {
                                    setIsMemorySettingsOpen(true);
                                }}
                                onVoiceSettings={() => {
                                    setIsVoiceSettingsOpen(true);
                                }}
                                onUsage={hubRole === 'owner' || hubRole === 'member'
                                    ? () => {
                                            setIsUsageOpen(true);
                                        }
                                    : undefined}
                                onAppUpdate={hubRole === 'owner'
                                    ? () => {
                                            setIsAppUpdateOpen(true);
                                        }
                                    : undefined}
                                onClose={() => {
                                    setIsAccountOpen(false);
                                }}
                            />
                        )
                    : null}
                {isBotProfileOpen && selectedBot !== undefined && !isConnectAppsOpen
                    ? (
                            <BotProfilePanel
                                bot={selectedBot}
                                onClose={() => {
                                    setIsBotProfileOpen(false);
                                }}
                                onRenameBot={handleRenameBot}
                                onChangeMascot={handleChangeMascot}
                                onDeleteBot={handleDeleteBot}
                                onOpenConnectApps={() => {
                                    setIsConnectAppsOpen(true);
                                }}
                                onOpenScreen={() => {
                                    setIsBotProfileOpen(false);
                                    setScreenRequestId(current => current + 1);
                                }}
                            />
                        )
                    : null}
                {isPeopleOpen && hubRole === 'owner' && !isConnectAppsOpen
                    ? (
                            <PeoplePanel
                                bots={bots}
                                onBotsChanged={() => {
                                    void refreshBotsAfterDeletion();
                                }}
                                onGroupsChanged={() => {
                                    listMyGroups()
                                        .then(setSharedGroups)
                                        .catch(() => undefined);
                                }}
                                onClose={() => {
                                    setIsPeopleOpen(false);
                                }}
                            />
                        )
                    : null}
                {isPeopleOpen && hubRole === 'group' && !isConnectAppsOpen
                    ? (
                            <GroupMembersPanel
                                onClose={() => {
                                    setIsPeopleOpen(false);
                                }}
                            />
                        )
                    : null}
                {isPeopleOpen && hubRole !== 'owner' && hubRole !== 'group' && !isConnectAppsOpen
                    ? (
                            <PeopleHubHint
                                role={hubRole}
                                onAccount={() => {
                                    setIsBotListOpen(false);
                                    setIsPeopleOpen(false);
                                    setIsAccountOpen(true);
                                }}
                                onClose={() => {
                                    setIsPeopleOpen(false);
                                }}
                            />
                        )
                    : null}
                {!isPeopleOpen && !isAccountOpen && !isConnectAppsOpen && selectedChannelId !== undefined
                    ? (
                            <ChannelView
                                key={selectedChannelId}
                                channel={channelDetail?.id === selectedChannelId ? channelDetail : undefined}
                                onPost={handlePostToChannel}
                                onStop={handleStopChannel}
                                onOpenBotList={() => {
                                    setIsBotListOpen(true);
                                }}
                                onEdit={() => {
                                    if (channelDetail?.id === selectedChannelId) {
                                        setGroupDialog('edit');
                                    }
                                }}
                            />
                        )
                    : null}
                {!isPeopleOpen && !isAccountOpen && selectedChannelId === undefined
                    ? (
                            <div className="conversation-host" hidden={isBotProfileOpen || isConnectAppsOpen}>
                                <ConversationView
                                    bot={selectedBot}
                                    chatId={chatId}
                                    threadBar={selectedBotId === undefined
                                        ? null
                                        : (
                                                <ThreadBar
                                                    botId={selectedBotId}
                                                    activeId={chatId ?? selectedBotId}
                                                    refreshKey={threadRefreshKey}
                                                    unreadIds={unreadIds}
                                                    onSelect={handleSelectChat}
                                                />
                                            )}
                                    bots={bots}
                                    mentionNames={mentionNames}
                                    loadCommands={loadCommands}
                                    mascotState={liveMascotState}
                                    onTypingChange={setIsOwnerTyping}
                                    messages={visibleMessages}
                                    draftStore={draftStore}
                                    isRunning={isRunning}
                                    activeToolName={activeToolName}
                                    attachments={botAttachments}
                                    isUploading={isUploading}
                                    onRemoveAttachment={handleRemoveAttachment}
                                    actions={messageActions}
                                    hasOlderMessages={hasOlderMessages}
                                    isLoadingOlder={isLoadingOlder}
                                    oldestLoadedSequence={oldestLoadedSequence}
                                    onLoadOlder={handleLoadOlder}
                                    onOpenBotList={() => {
                                        setIsBotListOpen(true);
                                    }}
                                    onRenameBot={handleRenameBot}
                                    onOpenProfile={() => {
                                        setIsBotDetailsOpen(true);
                                    }}
                                    onOpenSetupChat={(setupBotId) => {
                                        handleSelectBot(setupBotId);
                                    }}
                                    screenRequestId={screenRequestId}
                                    screenWatchId={screenWatchId}
                                    focusMessageId={selectedPaging === undefined ? undefined : focusMessage?.id}
                                    focusSequence={focusMessage?.sequence}
                                    onFocusHandled={() => {
                                        setFocusMessage(undefined);
                                    }}
                                    webhookUrls={botWebhookUrls}
                                    onHideWebhookUrl={(hidden) => {
                                        setWebhookUrls(current => current.filter(notice => notice !== hidden));
                                    }}
                                    personCredentials={botPersonCredentials}
                                    onHidePersonCredentials={(hidden) => {
                                        setPersonCredentials(current => current.filter(notice => notice !== hidden));
                                    }}
                                    onSend={handleSend}
                                    onStop={handleStop}
                                    backgroundTasks={backgroundWork?.botId === chatId ? backgroundWork?.tasks : undefined}
                                    backgroundTaskItems={backgroundWork?.botId === chatId ? backgroundWork?.taskItems : undefined}
                                    subagents={backgroundWork?.botId === chatId ? backgroundWork?.subagents : undefined}
                                    contextUsage={backgroundWork?.botId === chatId ? backgroundWork?.contextUsage : undefined}
                                    onStopBackgroundWork={handleStopBackgroundWork}
                                    onStopTask={handleStopTask}
                                    onAttach={handleAttach}
                                    onOpenVoiceSettings={() => {
                                        setIsBotListOpen(false);
                                        setIsConnectAppsOpen(false);
                                        setIsPeopleOpen(false);
                                        setIsBotProfileOpen(false);
                                        setIsAccountOpen(true);
                                        setIsVoiceSettingsOpen(true);
                                    }}
                                />
                            </div>
                        )
                    : null}
            </main>
            {activePendingStop !== undefined && pendingStopCopy !== undefined
                ? (
                        <ConfirmDialog
                            title={pendingStopCopy.title}
                            message={pendingStopCopy.message}
                            confirmLabel="Stop"
                            cancelLabel="Cancel"
                            onCancel={() => {
                                setPendingStop(undefined);
                            }}
                            onConfirm={() => {
                                executeConfirmedStop(activePendingStop);
                            }}
                        />
                    )
                : null}
        </div>
    );
}

export { App };
