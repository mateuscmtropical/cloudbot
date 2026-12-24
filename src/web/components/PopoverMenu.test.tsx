// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useBackButton } from '../useBackButton.ts';

import { PopoverMenu, PopoverMenuItem } from './PopoverMenu.tsx';
import { MoreIcon, PlusIcon } from './icons.tsx';

describe('PopoverMenu', () => {
    afterEach(() => {
        cleanup();
    });

    it('opens from its round button and closes after an item is selected', () => {
        const onSelect = vi.fn();

        render(
            <PopoverMenu label="Conversation options" triggerLabel="More options" triggerIcon={<MoreIcon />}>
                {close => <PopoverMenuItem label="Choose file" icon={<PlusIcon />} close={close} onSelect={onSelect} />}
            </PopoverMenu>,
        );

        const trigger = screen.getByRole('button', { name: 'More options' });

        fireEvent.click(trigger);

        expect(screen.getByRole('dialog', { name: 'Conversation options' }))
            .toBeTruthy();
        expect(trigger.getAttribute('aria-expanded'))
            .toBe('true');

        fireEvent.click(screen.getByRole('button', { name: 'Choose file' }));

        expect(onSelect)
            .toHaveBeenCalledTimes(1);
        expect(screen.queryByRole('dialog', { name: 'Conversation options' }))
            .toBeNull();
        expect(trigger.getAttribute('aria-expanded'))
            .toBe('false');
    });

    it('closes when Escape is pressed or the owner clicks outside', () => {
        const view = render(
            <PopoverMenu label="Attachment options" triggerLabel="Attach files" triggerIcon={<PlusIcon />}>
                {() => <input aria-label="Model select" />}
            </PopoverMenu>,
        );

        const trigger = screen.getByRole('button', { name: 'Attach files' });

        fireEvent.click(trigger);
        const modelSelect = view.container.querySelector<HTMLInputElement>('input[aria-label="Model select"]');

        if (modelSelect === null) {
            throw new Error('The model select is missing');
        }

        modelSelect.focus();
        fireEvent.keyDown(modelSelect, { key: 'Escape' });

        expect(screen.queryByRole('dialog', { name: 'Attachment options' }))
            .toBeNull();
        expect(document.activeElement)
            .toBe(trigger);

        fireEvent.click(trigger);
        fireEvent.pointerDown(document.body);

        expect(screen.queryByRole('dialog', { name: 'Attachment options' }))
            .toBeNull();
    });

    it('tells its children when it opens, and a panel closes from its scrim', () => {
        const seen: boolean[] = [];

        render(
            <PopoverMenu label="Options" triggerLabel="More options" triggerIcon={<MoreIcon />} variant="panel">
                {(_close, isOpen) => {
                    seen.push(isOpen);

                    return null;
                }}
            </PopoverMenu>,
        );

        fireEvent.click(screen.getByRole('button', { name: 'More options' }));
        expect(seen.at(-1))
            .toBe(true);

        fireEvent.click(screen.getByRole('button', { name: 'Close Options' }));
        expect(seen.at(-1))
            .toBe(false);
    });

    it('keeps child state mounted while the popover is closed', () => {
        const view = render(
            <PopoverMenu label="Conversation options" triggerLabel="More options" triggerIcon={<MoreIcon />}>
                {() => <input aria-label="Model draft" defaultValue="Default model" />}
            </PopoverMenu>,
        );

        fireEvent.click(screen.getByRole('button', { name: 'More options' }));
        const modelDraft = view.container.querySelector<HTMLInputElement>('input[aria-label="Model draft"]');

        if (modelDraft === null) {
            throw new Error('The model draft is missing');
        }

        fireEvent.change(modelDraft, { target: { value: 'Selected model' } });
        fireEvent.keyDown(document, { key: 'Escape' });

        expect(screen.queryByRole('dialog', { name: 'Conversation options' }))
            .toBeNull();
        expect(modelDraft.isConnected)
            .toBe(true);

        fireEvent.click(screen.getByRole('button', { name: 'More options' }));

        expect(view.container.querySelector('input[aria-label="Model draft"]'))
            .toBe(modelDraft);
        expect(modelDraft.value)
            .toBe('Selected model');
    });

    it('closes on back button without leaving the layer below and cleans up its history entry when closed another way', async () => {
        const entries: unknown[] = [null];
        let index = 0;
        const pushSpy = vi.spyOn(window.history, 'pushState')
            .mockImplementation((state: unknown) => {
                entries.splice(index + 1);
                entries.push(state);
                index += 1;
            });
        const goSpy = vi.spyOn(window.history, 'go')
            .mockImplementation((delta?: number) => {
                index = Math.max(0, index + (delta ?? 0));
                queueMicrotask(() => {
                    window.dispatchEvent(new PopStateEvent('popstate', { state: entries[index] }));
                });
            });
        const stateSpy = vi.spyOn(window.history, 'state', 'get')
            .mockImplementation(() => entries[index]);
        const leaveChat = vi.fn();

        function ChatWithMenu(): ReactElement {
            useBackButton(true, leaveChat);

            return (
                <PopoverMenu label="Conversation options" triggerLabel="More options" triggerIcon={<MoreIcon />} variant="panel">
                    {() => <p>Options body</p>}
                </PopoverMenu>
            );
        }

        try {
            render(<ChatWithMenu />);

            fireEvent.click(screen.getByRole('button', { name: 'More options' }));
            expect(screen.getByRole('dialog', { name: 'Conversation options' }))
                .toBeTruthy();
            expect(pushSpy)
                .toHaveBeenCalledTimes(2);

            // Simulate Android back press: closes only the sheet, stays in the chat.
            act(() => {
                index = Math.max(0, index - 1);
                window.dispatchEvent(new PopStateEvent('popstate', { state: entries[index] }));
            });

            expect(screen.queryByRole('dialog', { name: 'Conversation options' }))
                .toBeNull();
            expect(leaveChat)
                .not.toHaveBeenCalled();

            // Re-open and close via Escape: history must go back so no stale entry remains.
            fireEvent.click(screen.getByRole('button', { name: 'More options' }));
            fireEvent.keyDown(document, { key: 'Escape' });
            await act(async () => {
                await Promise.resolve();
            });

            expect(goSpy)
                .toHaveBeenCalledWith(-1);
            expect(leaveChat)
                .not.toHaveBeenCalled();

            // Next back press now leaves the chat as before.
            act(() => {
                index = Math.max(0, index - 1);
                window.dispatchEvent(new PopStateEvent('popstate', { state: entries[index] }));
            });
            expect(leaveChat)
                .toHaveBeenCalledTimes(1);
        } finally {
            pushSpy.mockRestore();
            goSpy.mockRestore();
            stateSpy.mockRestore();
        }
    });
});
