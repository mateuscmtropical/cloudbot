// Unsent message drafts saved in localStorage, keyed by chat or thread id.

const COMPOSER_DRAFTS_STORAGE_KEY = 'cloudbot.composerDrafts';

function readDraftMap(): Record<string, string> {
    try {
        const raw = window.localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY);

        if (raw === null) {
            return {};
        }

        const parsed: unknown = JSON.parse(raw);

        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            return {};
        }

        const entries = Object.entries(parsed as Record<string, unknown>)
            .filter((entry): entry is [string, string] => typeof entry[1] === 'string');

        return Object.fromEntries(entries);
    } catch {
        return {};
    }
}

function writeDraftMap(drafts: Record<string, string>): void {
    try {
        if (Object.keys(drafts).length === 0) {
            window.localStorage.removeItem(COMPOSER_DRAFTS_STORAGE_KEY);

            return;
        }

        const serialized = JSON.stringify(drafts);

        window.localStorage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, serialized);
    } catch {
        // The composer still works in memory when storage is unavailable or full.
    }
}

function loadComposerDraft(draftKey: string | undefined): string {
    if (draftKey === undefined || draftKey === '') {
        return '';
    }

    const drafts = readDraftMap();

    return drafts[draftKey] ?? '';
}

function saveComposerDraft(draftKey: string | undefined, text: string): void {
    if (draftKey === undefined || draftKey === '') {
        return;
    }

    const drafts = readDraftMap();

    if (text === '') {
        if (!(draftKey in drafts)) {
            return;
        }

        const remainingEntries = Object.entries(drafts)
            .filter(([key]) => key !== draftKey);
        const remainingDrafts = Object.fromEntries(remainingEntries);

        writeDraftMap(remainingDrafts);

        return;
    }

    if (drafts[draftKey] === text) {
        return;
    }

    writeDraftMap({ ...drafts, [draftKey]: text });
}

function clearComposerDraft(draftKey: string | undefined): void {
    saveComposerDraft(draftKey, '');
}

export { COMPOSER_DRAFTS_STORAGE_KEY, clearComposerDraft, loadComposerDraft, saveComposerDraft };
