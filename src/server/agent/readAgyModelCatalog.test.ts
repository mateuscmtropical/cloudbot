import { describe, expect, it } from 'vitest';

import type { ProviderModelCatalog } from '../providers/ProviderModelCatalogs.ts';
import { readAgyModelCatalog, toAgyModel } from './readAgyModelCatalog.ts';

// Rows printed by `agy models` 1.6.2.
const OUTPUT = [
    'Fetching available models...',
    'gemini-4-neon-high\tGemini Neon (High)',
    'gemini-4-neon-xhigh\tGemini Neon (XHigh)',
    'gemini-4-neon-low\tGemini Neon (Low)',
    'gemini-4-carbon-medium\tGemini Carbon (Medium)',
    'gemini-4-carbon-high\tGemini Carbon (High)',
    'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
    'gemini-pro-orchestrator\tOrchestrator (Carbon)',
    'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
    '',
].join('\r\n');

function readCatalog(): ProviderModelCatalog {
    const catalog = readAgyModelCatalog(OUTPUT);

    if (catalog === undefined) {
        throw new Error('The rows were not read.');
    }

    return catalog;
}

describe('readAgyModelCatalog', () => {
    it('joins the levels of each Gemini model and keeps a model without levels as it is', () => {
        expect(readCatalog().models)
            .toEqual([
                { id: 'gemini-4-neon', label: 'Gemini Neon', efforts: ['low', 'high', 'xhigh'], defaultEffort: 'high' },
                { id: 'gemini-4-carbon', label: 'Gemini Carbon', efforts: ['medium', 'high'], defaultEffort: 'medium' },
                { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)', efforts: [] },
                { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)', efforts: [] },
            ]);
    });

    it('gives no list for an output without models', () => {
        expect(readAgyModelCatalog('Please sign in first.\n'))
            .toBeUndefined();
    });
});

describe('toAgyModel', () => {
    it.each([
        ['gemini-4-neon', 'low', 'gemini-4-neon-low'],
        ['gemini-4-neon', 'xhigh', 'gemini-4-neon-xhigh'],
        ['gemini-4-neon', 'max', 'gemini-4-neon-xhigh'],
        ['gemini-4-neon', 'medium', 'gemini-4-neon-low'],
        ['gemini-4-neon', undefined, 'gemini-4-neon-high'],
        ['gemini-4-carbon', 'xhigh', 'gemini-4-carbon-high'],
        ['gemini-4-carbon', 'low', 'gemini-4-carbon-medium'],
        ['gemini-4-neon-xhigh', 'low', 'gemini-4-neon-xhigh'],
        ['gemini-pro-orchestrator', 'high', 'gemini-pro-orchestrator'],
        ['gemini-3.8-flash', 'low', undefined],
        ['gemini-4-carbon-xhigh', 'low', undefined],
        ['opus', 'low', undefined],
    ])('runs %s at %s as %s', (model, effort, slug) => {
        expect(toAgyModel(readCatalog(), model, effort))
            .toBe(slug);
    });
});
