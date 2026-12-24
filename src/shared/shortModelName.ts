import type { ProviderModelOptionSummary } from './providerTypes.ts';

const CLAUDE_FAMILY_PATTERN = /^(?:claude-)?(fable|opus|sonnet|haiku)(?:[-.\s].*)?$/i;
const DATE_SUFFIX_PATTERN = /-\d{8}$/;

function capitalize(word: string): string {
    if (word === '') {
        return word;
    }

    const head = word.slice(0, 1)
        .toUpperCase();
    const tail = word.slice(1)
        .toLowerCase();

    return `${head}${tail}`;
}

// Removes a leading provider name (such as "Gemini " before "4 Hydrogen") so "Gemini 4 Hydrogen" never stutters.
function stripLeadingProvider(name: string, providerLabel?: string): string {
    if (providerLabel === undefined || providerLabel === '') {
        return name;
    }

    const lowerName = name.toLowerCase();
    const lowerPrefix = `${providerLabel.toLowerCase()} `;

    if (lowerName.startsWith(lowerPrefix)) {
        const rest = name.slice(lowerPrefix.length)
            .trim();

        return rest === '' ? name : rest;
    }

    return name;
}

// Short human name for a model id or catalog label, suitable for the narrow chat usage strip and usage card.
// Examples: "claude-sonnet-5-6" -> "Sonnet", "gpt-6-luna" (with label "GPT-6 Luna") -> "GPT-6 Luna".
function shortModelName(
    model: string | null | undefined,
    providerLabel?: string,
    modelOptions?: ProviderModelOptionSummary[],
): string | null {
    if (model === null || model === undefined) {
        return null;
    }

    const trimmed = model.trim();

    if (trimmed === '') {
        return null;
    }

    const claudeMatch = CLAUDE_FAMILY_PATTERN.exec(trimmed);

    if (claudeMatch?.[1] !== undefined) {
        return capitalize(claudeMatch[1]);
    }

    const catalogLabel = modelOptions?.find(option => option.id === trimmed)?.label;
    const rawLabel = catalogLabel ?? trimmed.replace(DATE_SUFFIX_PATTERN, '');
    const claudeLabelMatch = CLAUDE_FAMILY_PATTERN.exec(rawLabel);

    if (claudeLabelMatch?.[1] !== undefined) {
        return capitalize(claudeLabelMatch[1]);
    }

    return stripLeadingProvider(rawLabel, providerLabel);
}

// Combines short model and effort into one compact label (for example "Sonnet medium" or "GPT-6 Luna").
function formatRuntimeBadge(model: string | null | undefined, effort: string | null | undefined): string | null {
    const parts = [model ?? null, effort ?? null].filter((part): part is string => part !== null && part !== '');

    return parts.length === 0 ? null : parts.join(' ');
}

export { formatRuntimeBadge, shortModelName };
