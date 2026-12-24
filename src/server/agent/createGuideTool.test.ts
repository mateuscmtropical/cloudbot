import { describe, expect, it } from 'vitest';

import {
    GUIDE_READ_TOOL_FULL_NAME,
    GUIDE_READ_TOOL_NAME,
    GUIDE_TEXTS,
    GUIDE_TOPICS,
    availableGuideTopics,
    createGuideReadTool,
} from './createGuideTool.ts';

function readText(result: { content: { type: string; text?: string }[] }): string {
    return result.content[0]?.text ?? '';
}

describe('availableGuideTopics', () => {
    it('always includes chat-search and adds only the enabled topics', () => {
        expect(availableGuideTopics())
            .toEqual(['chat-search']);
        expect(availableGuideTopics({ hasDesktop: true, hasEmail: true, hasRoutines: true }))
            .toEqual(['chat-search', 'desktop', 'routines', 'email']);
    });

    it('includes all fifteen topics when every capability flag is enabled', () => {
        const topics = availableGuideTopics({
            hasDesktop: true,
            hasRoutines: true,
            hasTasks: true,
            hasModels: true,
            hasLimits: true,
            hasWebhooks: true,
            hasWatches: true,
            hasTriggers: true,
            hasProviders: true,
            hasNotifications: true,
            hasPasskeys: true,
            hasPeopleAdmin: true,
            hasEmail: true,
            hasWhatsApp: true,
        });

        expect(topics)
            .toEqual([...GUIDE_TOPICS]);
    });
});

describe('createGuideReadTool', () => {
    it('uses the expected cloudbot tool name', () => {
        const guideTool = createGuideReadTool();

        expect(guideTool.name)
            .toBe(GUIDE_READ_TOOL_NAME);
        expect(GUIDE_READ_TOOL_FULL_NAME)
            .toBe('mcp__cloudbot__guide_read');
    });

    it('returns the trusted built-in guide text for every topic', async () => {
        const guideTool = createGuideReadTool(GUIDE_TOPICS);

        const checks = GUIDE_TOPICS.map(async (topic) => {
            const result = await guideTool.handler({ topic }, undefined);

            expect(result.isError)
                .toBeUndefined();
            expect(readText(result))
                .toBe(GUIDE_TEXTS[topic]);
        });

        await Promise.all(checks);
    });

    it('matches topic names case-insensitively', async () => {
        const guideTool = createGuideReadTool(['chat-search', 'routines']);
        const result = await guideTool.handler({ topic: 'Routines' }, undefined);

        expect(result.isError)
            .toBeUndefined();
        expect(readText(result))
            .toContain('routine_create');
    });

    it('refuses unknown or disabled topics and lists available ones', async () => {
        const guideTool = createGuideReadTool(['chat-search', 'email']);
        const disabled = await guideTool.handler({ topic: 'people' }, undefined);
        const missing = await guideTool.handler({ topic: 'nonexistent' }, undefined);

        expect(disabled.isError)
            .toBe(true);
        expect(readText(disabled))
            .toBe('Unknown guide topic "people". Available topics: chat-search, email.');
        expect(missing.isError)
            .toBe(true);
        expect(readText(missing))
            .toContain('Available topics: chat-search, email.');
    });

    it('keeps every guide free of em dashes, en dashes and semicolons', () => {
        const violating = GUIDE_TOPICS.filter(topic => /[—–;]/.test(GUIDE_TEXTS[topic]));

        expect(violating)
            .toEqual([]);
    });
});
