import { useEffect, useId, useRef, useState } from 'react';
import type { CSSProperties, ReactElement, ReactNode } from 'react';

import type { BotSummary } from '../../shared/chatTypes.ts';
import type { ChannelSummary } from '../../shared/channelTypes.ts';
import type { MyGroup } from '../../shared/peopleTypes.ts';
import type { MessageSearchHit } from '../../shared/searchTypes.ts';
import type { MascotState } from '../mascotState.ts';
import { nextTap } from '../doubleTap.ts';
import type { Tap } from '../doubleTap.ts';
import type { MascotHopPoint } from '../mascotHop.ts';
import { AppsGridIcon, MoreIcon, PeopleIcon, PlusIcon, SearchIcon } from './icons.tsx';
import { BotActionsMenu } from './BotActionsMenu.tsx';
import { BotListItem } from './BotListItem.tsx';
import { CloudMascot } from './CloudMascot.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { ListRow } from './ListRow.tsx';
import { MascotStack } from './MascotStack.tsx';
import { MessageSearchResults } from './MessageSearchResults.tsx';
import { PillField } from './PillField.tsx';
import { RenameField } from './RenameField.tsx';
import { RoundButton } from './RoundButton.tsx';

// Where the hop lands on the row, inside its rounded right end.
const ROW_EDGE_INSET = 24;
const GROUP_ROW_MASCOT_SIZE = 32;

interface BotListProps {
    bots: BotSummary[];
    selectedBotId: string | undefined;
    // The face of the selected bot, which is the live one. The other bots show the idle face.
    selectedMascotState: MascotState;
    channels: ChannelSummary[];
    selectedChannelId: string | undefined;
    isOpen: boolean;
    onSelectBot: (botId: string, sourceMascot: HTMLElement | null, rowEdge: MascotHopPoint) => void;
    onSelectChannel: (channelId: string) => void;
    onNewBot: () => void;
    // Opens the dialog that makes a group. Without it the list has no button for that.
    onNewGroup?: (() => void) | undefined;
    onConnectApps: () => void;
    personName?: string | undefined;
    // Opens Account for the owner, whether or not this CloudBot is in a hub.
    onAccount?: (() => void) | undefined;
    onPeople?: (() => void) | undefined;
    // Saves a new name for a bot, after a double tap on its row. It answers why the name was refused, or nothing. Without it the rows cannot be renamed.
    onRenameBot?: ((botId: string, name: string) => Promise<string | undefined>) | undefined;
    // Deletes a bot and answers with the server reason when it refuses.
    onDeleteBot?: ((botId: string) => Promise<string | undefined>) | undefined;
    // Opens a chat at a message the search found. Without it the search field looks only at bot names.
    onOpenSearchHit?: ((hit: MessageSearchHit) => void) | undefined;
    // The shared groups this person works in with other people. Each opens through the hub.
    sharedGroups?: MyGroup[];
}

const SHARED_ROLE_LABELS: Record<MyGroup['role'], string> = { owner: 'You own it', admin: 'Admin', member: 'Member' };

function initialsFromName(name: string): string {
    const words = name.trim()
        .split(/\s+/)
        .filter(word => word.length > 0);
    const initialLetters = words.slice(0, 2)
        .map(word => Array.from(word)[0] ?? '');
    const initials = initialLetters
        .join('');

    return initials.toLocaleUpperCase();
}

interface FloatingAction {
    key: 'people' | 'search' | 'new-bot';
    label: string;
    icon: ReactNode;
}

function BotList({ bots, selectedBotId, selectedMascotState, channels, selectedChannelId, isOpen, onSelectBot, onSelectChannel, onNewBot, onNewGroup, onConnectApps, personName, onAccount, onPeople, onRenameBot, onDeleteBot, onOpenSearchHit, sharedGroups = [] }: BotListProps): ReactElement {
    const [renamingBotId, setRenamingBotId] = useState<string | undefined>(undefined);
    const [actionsBotId, setActionsBotId] = useState<string | undefined>(undefined);
    const [deletingBotId, setDeletingBotId] = useState<string | undefined>(undefined);
    const [deleteError, setDeleteError] = useState<string | undefined>(undefined);
    const [isDeleting, setIsDeleting] = useState(false);
    const [isActionsOpen, setIsActionsOpen] = useState(false);
    const [wasListOpen, setWasListOpen] = useState(isOpen);
    const [searchValue, setSearchValue] = useState('');
    const searchInputRef = useRef<HTMLInputElement>(null);
    const fabRef = useRef<HTMLDivElement>(null);
    const actionsMenuId = useId();
    const lastTapRef = useRef<Tap | undefined>(undefined);

    if (wasListOpen !== isOpen) {
        setWasListOpen(isOpen);

        if (!isOpen && isActionsOpen) {
            setIsActionsOpen(false);
        }
    }

    useEffect(() => {
        if (!isActionsOpen) {
            return undefined;
        }

        const handleKeyDown = (event: KeyboardEvent): void => {
            if (event.key === 'Escape') {
                setIsActionsOpen(false);
            }
        };
        const handlePointerDown = (event: PointerEvent): void => {
            const target = event.target instanceof Node ? event.target : null;

            if (target !== null && fabRef.current?.contains(target) !== true) {
                setIsActionsOpen(false);
            }
        };

        document.addEventListener('keydown', handleKeyDown);
        document.addEventListener('pointerdown', handlePointerDown);

        return () => {
            document.removeEventListener('keydown', handleKeyDown);
            document.removeEventListener('pointerdown', handlePointerDown);
        };
    }, [isActionsOpen]);

    const floatingActions: FloatingAction[] = [
        ...(onPeople === undefined
            ? []
            : [{ key: 'people' as const, label: 'People', icon: <PeopleIcon /> }]),
        { key: 'search', label: 'Focus search', icon: <SearchIcon /> },
        { key: 'new-bot', label: 'New bot', icon: <PlusIcon /> },
    ];

    function handleFloatingAction(key: FloatingAction['key']): void {
        setIsActionsOpen(false);

        if (key === 'people') {
            onPeople?.();

            return;
        }

        if (key === 'search') {
            searchInputRef.current?.focus();

            return;
        }

        onNewBot();
    }
    const className = isOpen ? 'bot-list is-open' : 'bot-list';
    const initials = personName === undefined ? '' : initialsFromName(personName);
    const accountInitials = initials.length === 0 ? 'CB' : initials;
    const normalizedSearch = searchValue.trim()
        .toLocaleLowerCase();
    const visibleBots = bots.filter(bot => bot.name.toLocaleLowerCase()
        .includes(normalizedSearch));
    const canManageBots = onRenameBot !== undefined && onDeleteBot !== undefined;
    const botToDelete = bots.find(bot => bot.id === deletingBotId);

    async function confirmDeleteBot(): Promise<void> {
        if (botToDelete === undefined || onDeleteBot === undefined) {
            return;
        }

        setIsDeleting(true);
        try {
            const error = await onDeleteBot(botToDelete.id);

            if (error !== undefined) {
                setDeleteError(error);

                return;
            }

            setDeleteError(undefined);
            setDeletingBotId(undefined);
        } catch {
            setDeleteError('The bot could not be deleted.');
        } finally {
            setIsDeleting(false);
        }
    }

    return (
        <>
            <aside className={className} aria-label="Bots">
                <div className="bot-list-header">
                    {onAccount === undefined
                        ? <span className="bot-list-header-spacer" aria-hidden="true" />
                        : <RoundButton label="Account" tone="avatar" onClick={onAccount}>{accountInitials}</RoundButton>}
                </div>
                <div className="bot-items">
                    {visibleBots.map((bot) => {
                        const isSelected = bot.id === selectedBotId;
                        const selectedClassName = isSelected ? 'bot-item is-selected' : 'bot-item';
                        const itemClassName = bot.hasUnread ? `${selectedClassName} is-unread` : selectedClassName;
                        const mascotState = isSelected ? selectedMascotState : 'idle';

                        if (renamingBotId === bot.id && onRenameBot !== undefined) {
                            return (
                                <div key={bot.id} className={`${itemClassName} is-renaming`}>
                                    <CloudMascot color={bot.mascotColor} shape={bot.mascotShape} eyes={bot.mascotEyes} state={mascotState} size={40} isActive={isSelected} />
                                    <span className="bot-text">
                                        <span className="bot-name-line">
                                            <RenameField
                                                name={bot.name}
                                                label={`Name of ${bot.name}`}
                                                onSubmit={newName => onRenameBot(bot.id, newName)}
                                                onClose={() => {
                                                    setRenamingBotId(undefined);
                                                }}
                                            />
                                        </span>
                                        <span className="bot-preview">{bot.lastMessagePreview}</span>
                                    </span>
                                </div>
                            );
                        }

                        const botActions = canManageBots
                            ? (
                                    <BotActionsMenu
                                        botName={bot.name}
                                        isOpen={actionsBotId === bot.id}
                                        onOpenChange={(nextIsOpen) => {
                                            setActionsBotId(nextIsOpen ? bot.id : undefined);
                                        }}
                                        onRename={() => {
                                            setActionsBotId(undefined);
                                            setRenamingBotId(bot.id);
                                        }}
                                        onDelete={() => {
                                            setActionsBotId(undefined);
                                            setDeleteError(undefined);
                                            setDeletingBotId(bot.id);
                                        }}
                                    />
                                )
                            : undefined;

                        return (
                            <BotListItem
                                key={bot.id}
                                bot={bot}
                                isSelected={isSelected}
                                mascotState={mascotState}
                                actions={botActions}
                                onOpenActions={canManageBots
                                    ? () => {
                                            setActionsBotId(bot.id);
                                        }
                                    : undefined}
                                onPointerUp={(event) => {
                                    // A double tap on the row renames the bot. The first tap still selects it.
                                    const result = nextTap(lastTapRef.current, bot.id, event.timeStamp);

                                    lastTapRef.current = result.tap;

                                    if (result.isDouble && event.button === 0 && onRenameBot !== undefined) {
                                        setRenamingBotId(bot.id);
                                    }
                                }}
                                onClick={(event) => {
                                    const sourceMascot = event.currentTarget.querySelector<HTMLElement>('.cloud-mascot');
                                    // The mascot hops along the row to its right edge, then down into the chat.
                                    const rowRect = event.currentTarget.getBoundingClientRect();
                                    const rowEdge: MascotHopPoint = { x: rowRect.right - ROW_EDGE_INSET, y: rowRect.top + rowRect.height / 2 };

                                    onSelectBot(bot.id, sourceMascot, rowEdge);
                                }}
                            />
                        );
                    })}
                    {channels.length === 0 && onNewGroup === undefined
                        ? null
                        : (
                                <div className="channel-section-header">
                                    <p className="channel-section-title">Groups</p>
                                    {onNewGroup === undefined
                                        ? null
                                        : <button type="button" className="icon-button channel-section-add" aria-label="New group" onClick={onNewGroup}><PlusIcon /></button>}
                                </div>
                            )}
                    {channels.map((channel) => {
                        const isSelected = channel.id === selectedChannelId;
                        const itemClassName = isSelected ? 'bot-item is-selected' : 'bot-item';
                        const memberNames = channel.members.map(member => (member.isManager ? `${member.name} (manager)` : member.name));
                        const rosterText = memberNames.join(', ');

                        return (
                            <ListRow
                                key={channel.id}
                                title={channel.name}
                                description={channel.isIsolated ? `Isolated. ${rosterText}` : rosterText}
                                leadingIcon={<MascotStack members={channel.members} size={GROUP_ROW_MASCOT_SIZE} />}
                                className={`${itemClassName} channel-list-row`}
                                ariaCurrent={isSelected}
                                onClick={() => {
                                    onSelectChannel(channel.id);
                                }}
                            />
                        );
                    })}
                    {sharedGroups.length === 0
                        ? null
                        : (
                                <div className="channel-section-header">
                                    <p className="channel-section-title">Shared with people</p>
                                </div>
                            )}
                    {sharedGroups.map(group => (
                        <ListRow
                            key={group.name}
                            title={group.name}
                            description={SHARED_ROLE_LABELS[group.role]}
                            leadingIcon={<span className="shared-group-avatar"><PeopleIcon /></span>}
                            className="bot-item channel-list-row"
                            onClick={() => {
                                window.location.assign(group.openPath);
                            }}
                        />
                    ))}
                    {onOpenSearchHit === undefined
                        ? null
                        : <MessageSearchResults query={searchValue} bots={bots} onOpenHit={onOpenSearchHit} />}
                </div>
                <div className="bot-list-footer-wrap">
                    <div ref={fabRef} className="bot-list-fab" data-open={isActionsOpen ? 'true' : 'false'}>
                        <div id={actionsMenuId} className="bot-list-fab-bubbles" aria-hidden={!isActionsOpen}>
                            {floatingActions.map((action, index) => {
                                // Rightmost bubble sits closest to the three-dots trigger, so it emerges first and retracts last.
                                const distanceFromTrigger = floatingActions.length - index;
                                const openIndex = distanceFromTrigger - 1;
                                const closeIndex = index;
                                const bubbleStyle = {
                                    '--fab-distance': String(distanceFromTrigger),
                                    '--fab-open-index': String(openIndex),
                                    '--fab-close-index': String(closeIndex),
                                } as CSSProperties;

                                return (
                                    <span key={action.key} className="bot-list-fab-bubble" style={bubbleStyle}>
                                        <RoundButton
                                            label={action.label}
                                            tabIndex={isActionsOpen ? 0 : -1}
                                            onClick={() => {
                                                handleFloatingAction(action.key);
                                            }}
                                        >
                                            {action.icon}
                                        </RoundButton>
                                    </span>
                                );
                            })}
                        </div>
                        <span className="bot-list-fab-trigger">
                            <RoundButton
                                label="More actions"
                                ariaExpanded={isActionsOpen}
                                ariaControls={actionsMenuId}
                                onClick={() => {
                                    setIsActionsOpen(open => !open);
                                }}
                            >
                                <MoreIcon />
                            </RoundButton>
                        </span>
                    </div>
                    <div className="bot-list-footer">
                        <RoundButton label="Connect apps" onClick={onConnectApps}><AppsGridIcon /></RoundButton>
                        <PillField leftIcon={<SearchIcon />} className="bot-list-search">
                            <input
                                ref={searchInputRef}
                                type="search"
                                className="bot-list-search-input"
                                aria-label="Search bots and messages"
                                placeholder="Search"
                                value={searchValue}
                                onChange={(event) => {
                                    setSearchValue(event.currentTarget.value);
                                }}
                            />
                        </PillField>
                    </div>
                </div>
            </aside>
            {botToDelete === undefined
                ? null
                : (
                        <ConfirmDialog
                            title={`Delete ${botToDelete.name}?`}
                            message={`The chats, rules, routines, webhooks, secrets, and files for ${botToDelete.name} will be removed for good.`}
                            error={deleteError}
                            isBusy={isDeleting}
                            onConfirm={() => {
                                void confirmDeleteBot();
                            }}
                            onCancel={() => {
                                setDeleteError(undefined);
                                setDeletingBotId(undefined);
                            }}
                        />
                    )}
        </>
    );
}

export { BotList };
export type { BotListProps };
