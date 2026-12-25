// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { BotSummary } from '../../shared/chatTypes.ts';
import type { ChannelSummary } from '../../shared/channelTypes.ts';
import { BotList } from './BotList.tsx';

const BOTS: BotSummary[] = [
    { id: 'bot-a', name: 'Ana', title: 'Assistant', mascotColor: 'blue', mascotShape: 'puff', mascotEyes: 'smile', mascotWeather: 'auto', mascotBolt: 'down', lastMessagePreview: '', hasUnread: false, lastMessageSequence: 0 },
    { id: 'bot-b', name: 'Bia', title: 'Assistant', mascotColor: 'pink', mascotShape: 'bubble', mascotEyes: 'smile', mascotWeather: 'auto', mascotBolt: 'down', lastMessagePreview: '', hasUnread: false, lastMessageSequence: 0 },
];

describe('BotList', () => {
    afterEach(() => {
        cleanup();
        vi.useRealTimers();
    });

    it('replaces the three top action buttons with a floating menu that fans them out sideways and retracts them', () => {
        const onPeople = vi.fn();
        const onNewBot = vi.fn();
        const { container } = render(
            <BotList bots={BOTS} selectedBotId={undefined} selectedMascotState="idle" channels={[]} selectedChannelId={undefined} isOpen={false} onSelectBot={vi.fn()} onSelectChannel={vi.fn()} onNewBot={onNewBot} onConnectApps={vi.fn()} onPeople={onPeople} />,
        );
        const headerButtons = Array.from(container.querySelectorAll('.bot-list-header button'));
        const trigger = screen.getByRole('button', { name: 'More actions' });
        const fab = container.querySelector('.bot-list-fab');
        const bubblesContainer = container.querySelector('.bot-list-fab-bubbles');

        expect(headerButtons)
            .toHaveLength(0);
        expect(trigger.getAttribute('aria-expanded'))
            .toBe('false');
        expect(fab?.getAttribute('data-open'))
            .toBe('false');
        expect(bubblesContainer?.getAttribute('aria-hidden'))
            .toBe('true');

        fireEvent.click(trigger);

        expect(trigger.getAttribute('aria-expanded'))
            .toBe('true');
        expect(fab?.getAttribute('data-open'))
            .toBe('true');
        expect(bubblesContainer?.getAttribute('aria-hidden'))
            .toBe('false');

        const bubbleLabels = Array.from(container.querySelectorAll('.bot-list-fab-bubble button'))
            .map(button => button.getAttribute('aria-label'));

        expect(bubbleLabels)
            .toEqual(['People', 'Focus search', 'New bot']);

        // Stagger indices fan out closest-to-trigger first and retract furthest-first.
        const bubbles = Array.from(container.querySelectorAll<HTMLElement>('.bot-list-fab-bubble'));

        expect(bubbles.map(bubble => [bubble.style.getPropertyValue('--fab-open-index'), bubble.style.getPropertyValue('--fab-close-index')]))
            .toEqual([['2', '0'], ['1', '1'], ['0', '2']]);

        // Tapping the trigger again retracts the bubbles.
        fireEvent.click(trigger);
        expect(trigger.getAttribute('aria-expanded'))
            .toBe('false');
        expect(bubblesContainer?.getAttribute('aria-hidden'))
            .toBe('true');

        // Reopening and pressing Escape also retracts them.
        fireEvent.click(trigger);
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(trigger.getAttribute('aria-expanded'))
            .toBe('false');
    });

    it('lists the shared groups and opens one through the hub', () => {
        const assign = vi.spyOn(window.location, 'assign')
            .mockImplementation(() => undefined);

        render(
            <BotList bots={BOTS} selectedBotId={undefined} selectedMascotState="idle" channels={[]} selectedChannelId={undefined} isOpen={false} onSelectBot={vi.fn()} onSelectChannel={vi.fn()} onNewBot={vi.fn()} onConnectApps={vi.fn()} sharedGroups={[{ name: 'team', openPath: '/__hub/groups/team/open', role: 'admin' }]} />,
        );

        expect(screen.getByText('Shared with people'))
            .toBeTruthy();
        fireEvent.click(screen.getByText('team'));
        expect(assign)
            .toHaveBeenCalledWith('/__hub/groups/team/open');
        assign.mockRestore();
    });

    it('keeps Account and People reachable on standalone and hub lists', () => {
        const props = { bots: BOTS, selectedBotId: undefined, selectedMascotState: 'idle' as const, channels: [], selectedChannelId: undefined, isOpen: false, onSelectBot: vi.fn(), onSelectChannel: vi.fn(), onNewBot: vi.fn(), onConnectApps: vi.fn(), onPeople: vi.fn() };
        const onAccount = vi.fn();
        const { container, rerender } = render(<BotList {...props} onAccount={onAccount} />);

        expect(screen.getByText('CB'))
            .toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
        fireEvent.click(screen.getByRole('button', { name: 'People' }));
        expect(props.onPeople)
            .toHaveBeenCalledTimes(1);
        fireEvent.click(screen.getByRole('button', { name: 'Account' }));
        expect(onAccount)
            .toHaveBeenCalledTimes(1);

        rerender(<BotList {...props} personName="Maria Regina" onAccount={onAccount} />);
        expect(container.querySelector('.bot-list-header .round-button-avatar')?.textContent)
            .toBe('MR');
        fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
        expect(screen.getByRole('button', { name: 'People' }))
            .toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: 'Account' }));

        expect(onAccount)
            .toHaveBeenCalledTimes(2);
    });

    it('focuses the bottom search pill from the floating search button and retracts the menu', () => {
        render(
            <BotList bots={BOTS} selectedBotId={undefined} selectedMascotState="idle" channels={[]} selectedChannelId={undefined} isOpen={false} onSelectBot={vi.fn()} onSelectChannel={vi.fn()} onNewBot={vi.fn()} onConnectApps={vi.fn()} onPeople={vi.fn()} onAccount={vi.fn()} />,
        );

        const searchInput = screen.getByRole('searchbox', { name: 'Search bots and messages' });
        const trigger = screen.getByRole('button', { name: 'More actions' });

        fireEvent.click(trigger);
        fireEvent.click(screen.getByRole('button', { name: 'Focus search' }));

        expect(document.activeElement)
            .toBe(searchInput);
        expect(trigger.getAttribute('aria-expanded'))
            .toBe('false');
    });

    it('filters bots by name from the controlled search field', () => {
        render(
            <BotList bots={BOTS} selectedBotId={undefined} selectedMascotState="idle" channels={[]} selectedChannelId={undefined} isOpen={false} onSelectBot={vi.fn()} onSelectChannel={vi.fn()} onNewBot={vi.fn()} onConnectApps={vi.fn()} onPeople={vi.fn()} />,
        );

        fireEvent.change(screen.getByRole('searchbox', { name: 'Search bots and messages' }), { target: { value: 'bia' } });

        expect(screen.getByText('Bia'))
            .toBeTruthy();
        expect(screen.queryByText('Ana'))
            .toBeNull();
    });

    it('shows a mascot in each bot, in the bot color and shape', () => {
        const { container } = render(
            <BotList bots={BOTS} selectedBotId={undefined} selectedMascotState="idle" channels={[]} selectedChannelId={undefined} isOpen={false} onSelectBot={vi.fn()} onSelectChannel={vi.fn()} onNewBot={vi.fn()} onConnectApps={vi.fn()} onPeople={vi.fn()} />,
        );
        const mascots = container.querySelectorAll('.bot-item .cloud-mascot');

        expect(mascots)
            .toHaveLength(2);
        expect(mascots[1]?.getAttribute('data-shape'))
            .toBe('bubble');
        expect(container.querySelector('.bot-item .avatar'))
            .toBeNull();
    });

    it('shows the live face on the selected bot and the idle face on the others', () => {
        const { container } = render(
            <BotList bots={BOTS} selectedBotId="bot-a" selectedMascotState="thinking" channels={[]} selectedChannelId={undefined} isOpen={false} onSelectBot={vi.fn()} onSelectChannel={vi.fn()} onNewBot={vi.fn()} onConnectApps={vi.fn()} onPeople={vi.fn()} />,
        );
        const selectedFace = container.querySelector('.bot-item.is-selected .cloud-mascot');
        const otherFace = container.querySelector('.bot-item:not(.is-selected) .cloud-mascot');

        expect(selectedFace?.getAttribute('data-state'))
            .toBe('thinking');
        expect(otherFace?.getAttribute('data-state'))
            .toBe('idle');
    });

    it('lists each channel with its roster, and opens it when pressed', () => {
        const onSelectChannel = vi.fn();
        const channels: ChannelSummary[] = [
            {
                id: 'channel-1',
                name: 'Project',
                isIsolated: false,
                members: [
                    { botId: 'bot-a', name: 'Ana', mascotColor: 'blue', mascotShape: 'puff', mascotEyes: 'smile', isManager: true },
                    { botId: 'bot-b', name: 'Bia', mascotColor: 'pink', mascotShape: 'bubble', mascotEyes: 'smile', isManager: false },
                ],
            },
        ];
        const { container, getByText } = render(
            <BotList bots={BOTS} selectedBotId={undefined} selectedMascotState="idle" channels={channels} selectedChannelId={undefined} isOpen={false} onSelectBot={vi.fn()} onSelectChannel={onSelectChannel} onNewBot={vi.fn()} onConnectApps={vi.fn()} onPeople={vi.fn()} />,
        );

        expect(getByText('Ana (manager), Bia'))
            .toBeDefined();
        expect(container.querySelector('.channel-section-title'))
            .not.toBeNull();

        fireEvent.click(getByText('Project'));

        expect(onSelectChannel)
            .toHaveBeenCalledWith('channel-1');
    });

    it('offers a new group even with none yet, and marks an isolated group', () => {
        const onNewGroup = vi.fn();
        const channels: ChannelSummary[] = [{ id: 'channel-1', name: 'Project', isIsolated: true, members: [{ botId: 'bot-a', name: 'Ana', mascotColor: 'blue', mascotShape: 'puff', mascotEyes: 'smile', isManager: true }] }];
        const { getByRole, getByText, rerender } = render(
            <BotList bots={BOTS} selectedBotId={undefined} selectedMascotState="idle" channels={[]} selectedChannelId={undefined} isOpen={false} onSelectBot={vi.fn()} onSelectChannel={vi.fn()} onNewBot={vi.fn()} onNewGroup={onNewGroup} onConnectApps={vi.fn()} onPeople={vi.fn()} />,
        );

        fireEvent.click(getByRole('button', { name: 'New group' }));
        rerender(
            <BotList bots={BOTS} selectedBotId={undefined} selectedMascotState="idle" channels={channels} selectedChannelId={undefined} isOpen={false} onSelectBot={vi.fn()} onSelectChannel={vi.fn()} onNewBot={vi.fn()} onNewGroup={onNewGroup} onConnectApps={vi.fn()} onPeople={vi.fn()} />,
        );

        expect(onNewGroup)
            .toHaveBeenCalledOnce();
        expect(getByText('Isolated. Ana (manager)'))
            .toBeDefined();
    });

    it('opens a bot menu on right click without adding actions to channels', () => {
        const onSelectBot = vi.fn();
        const channels: ChannelSummary[] = [{ id: 'channel-1', name: 'Project', isIsolated: false, members: [] }];

        render(
            <BotList
                bots={BOTS}
                selectedBotId={undefined}
                selectedMascotState="idle"
                channels={channels}
                selectedChannelId={undefined}
                isOpen={false}
                onSelectBot={onSelectBot}
                onSelectChannel={vi.fn()}
                onNewBot={vi.fn()}
                onConnectApps={vi.fn()}
                onPeople={vi.fn()}
                onRenameBot={vi.fn(() => Promise.resolve(undefined))}
                onDeleteBot={vi.fn(() => Promise.resolve(undefined))}
            />,
        );

        const anaRow = screen.getByRole('button', { name: 'Ana' });

        fireEvent.contextMenu(anaRow);

        expect(screen.getByRole('dialog', { name: 'Actions for Ana' }))
            .toBeTruthy();
        expect(screen.queryByRole('button', { name: 'More options for Project' }))
            .toBeNull();
        expect(onSelectBot)
            .not.toHaveBeenCalled();
    });

    it('opens the bot menu after a touch hold, suppresses selection, and shows a delete refusal', async () => {
        vi.useFakeTimers();
        const onSelectBot = vi.fn();
        const onDeleteBot = vi.fn(() => Promise.resolve('The last bot cannot be deleted.'));

        render(
            <BotList
                bots={BOTS}
                selectedBotId={undefined}
                selectedMascotState="idle"
                channels={[]}
                selectedChannelId={undefined}
                isOpen={false}
                onSelectBot={onSelectBot}
                onSelectChannel={vi.fn()}
                onNewBot={vi.fn()}
                onConnectApps={vi.fn()}
                onPeople={vi.fn()}
                onRenameBot={vi.fn(() => Promise.resolve(undefined))}
                onDeleteBot={onDeleteBot}
            />,
        );

        const anaRow = screen.getByRole('button', { name: 'Ana' });

        fireEvent.pointerDown(anaRow, { pointerType: 'touch', pointerId: 1, button: 0, clientX: 20, clientY: 20 });
        act(() => {
            vi.advanceTimersByTime(450);
        });
        fireEvent.pointerUp(anaRow, { pointerType: 'touch', pointerId: 1, button: 0, clientX: 20, clientY: 20 });
        fireEvent.click(anaRow);

        expect(screen.getByRole('dialog', { name: 'Actions for Ana' }))
            .toBeTruthy();
        expect(onSelectBot)
            .not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
        expect(screen.getByRole('alertdialog', { name: 'Delete Ana?' }).textContent)
            .toContain('chats, rules, routines, webhooks, secrets, and files');

        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
            await Promise.resolve();
        });

        expect(onDeleteBot)
            .toHaveBeenCalledWith('bot-a');
        const alertText = screen.getByRole('alert').textContent;

        expect(alertText)
            .toContain('The last bot cannot be deleted.');
    });
});
