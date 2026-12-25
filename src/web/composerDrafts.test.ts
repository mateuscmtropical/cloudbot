// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { COMPOSER_DRAFTS_STORAGE_KEY, clearComposerDraft, loadComposerDraft, saveComposerDraft } from './composerDrafts.ts';

describe('composerDrafts', () => {
    afterEach(() => {
        window.localStorage.clear();
        vi.restoreAllMocks();
    });

    it('saves and loads separate drafts per chat and thread, and removes them when cleared', () => {
        saveComposerDraft('bot-1', 'Draft on main chat');
        saveComposerDraft('thread-2', 'Draft on side thread');

        expect(loadComposerDraft('bot-1'))
            .toBe('Draft on main chat');
        expect(loadComposerDraft('thread-2'))
            .toBe('Draft on side thread');
        expect(loadComposerDraft('bot-other'))
            .toBe('');

        clearComposerDraft('bot-1');

        expect(loadComposerDraft('bot-1'))
            .toBe('');
        expect(loadComposerDraft('thread-2'))
            .toBe('Draft on side thread');

        saveComposerDraft('thread-2', '');
        expect(window.localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY))
            .toBeNull();
    });

    it('ignores missing keys and survives corrupt or blocked localStorage', () => {
        saveComposerDraft(undefined, 'ignored');
        expect(loadComposerDraft(undefined))
            .toBe('');

        window.localStorage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, '{not-json');
        expect(loadComposerDraft('bot-1'))
            .toBe('');

        vi.spyOn(Storage.prototype, 'setItem')
            .mockImplementation(() => {
                throw new Error('QuotaExceededError');
            });
        expect(() => {
            saveComposerDraft('bot-1', 'still safe');
        })
            .not.toThrow();
    });
});
