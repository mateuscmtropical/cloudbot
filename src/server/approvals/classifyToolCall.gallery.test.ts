import { describe, expect, it } from 'vitest';

import { classifyToolCall } from './classifyToolCall.ts';
import { createToolCallReviewer } from './createToolCallReviewer.ts';

describe('gallery approvals', () => {
    it('lets the bot list the gallery without a review', () => {
        expect(classifyToolCall({ toolName: 'mcp__cloudbot__gallery_list', input: {} }))
            .toBe('skip');
    });

    it('always asks the owner before an install or a share', () => {
        expect(classifyToolCall({ toolName: 'mcp__cloudbot__gallery_install', input: { file: 'a.json' } }))
            .toBe('always-ask');
        expect(classifyToolCall({ toolName: 'mcp__cloudbot__gallery_share', input: {} }))
            .toBe('always-ask');
    });

    it('takes the install and share cards from the stores', async () => {
        const reviewer = createToolCallReviewer({
            describeGalleryInstall: () => Promise.resolve({ decision: 'ask', summary: 'Install card.', detail: 'Name: "Ana"' }),
            describeGalleryShare: () => Promise.resolve({ decision: 'ask', summary: 'Share card.', detail: 'File: templates/ana.json' }),
        });
        const signal = new AbortController().signal;

        const installVerdict = await reviewer('bot-1', { toolName: 'mcp__cloudbot__gallery_install', input: { file: 'ana.json' } }, signal);
        const shareVerdict = await reviewer('bot-1', { toolName: 'mcp__cloudbot__gallery_share', input: {} }, signal);

        expect(installVerdict)
            .toEqual({ decision: 'ask', summary: 'Install card.', detail: 'Name: "Ana"' });
        expect(shareVerdict)
            .toEqual({ decision: 'ask', summary: 'Share card.', detail: 'File: templates/ana.json' });
    });

    it('refuses a gallery change when its card cannot be built', async () => {
        const reviewer = createToolCallReviewer({
        });
        const verdict = await reviewer('bot-1', { toolName: 'mcp__cloudbot__gallery_share', input: {} }, new AbortController().signal);

        expect(verdict.decision)
            .toBe('deny');
    });
});
