import { describe, expect, it } from 'vitest';

import { formatRuntimeBadge, shortModelName } from './shortModelName.ts';

describe('shortModelName', () => {
    it('shortens Claude model ids and aliases to family names', () => {
        expect(shortModelName('claude-sonnet-5-6', 'Claude'))
            .toBe('Sonnet');
        expect(shortModelName('claude-opus-5-6', 'Claude'))
            .toBe('Opus');
        expect(shortModelName('claude-haiku-5-5', 'Claude'))
            .toBe('Haiku');
        expect(shortModelName('sonnet', 'Claude', [{ id: 'sonnet', label: 'Sonnet 5.6', efforts: ['low', 'medium'] }]))
            .toBe('Sonnet');
        expect(shortModelName('claude-fable-1', 'Claude'))
            .toBe('Fable');
    });

    it('uses catalog labels and avoids repeating the provider name', () => {
        expect(shortModelName('gpt-6-luna', 'ChatGPT', [{ id: 'gpt-6-luna', label: 'GPT-6 Luna', efforts: ['low'] }]))
            .toBe('GPT-6 Luna');
        expect(shortModelName('gemini-4-hydrogen', 'Gemini', [{ id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', efforts: ['high'] }]))
            .toBe('4 Hydrogen');
        expect(shortModelName('grok-4', 'Grok', [{ id: 'grok-4', label: 'Grok 4', efforts: [] }]))
            .toBe('4');
        expect(shortModelName('custom-model-20260101', 'OpenCode'))
            .toBe('custom-model');
        expect(shortModelName(null, 'Claude'))
            .toBeNull();
    });

    it('formats model and effort badges with or without effort', () => {
        expect(formatRuntimeBadge('Sonnet', 'medium'))
            .toBe('Sonnet medium');
        expect(formatRuntimeBadge('GPT-6 Luna', null))
            .toBe('GPT-6 Luna');
        expect(formatRuntimeBadge(null, 'high'))
            .toBe('high');
        expect(formatRuntimeBadge(null, null))
            .toBeNull();
    });
});
