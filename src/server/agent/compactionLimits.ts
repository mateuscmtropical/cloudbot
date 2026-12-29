import { baseProviderOf } from '../providers/providerAccounts.ts';
import type { ProviderAccountId } from '../providers/providerAccounts.ts';

// The context size where the CLI of a turn compacts the conversation. A model with a smaller context compacts earlier,
// at its own safe point: both CLIs take the lower of the two.
const COMPACT_AT_TOKENS = 400_000;
// The Claude CLI compacts this far below its autoCompactWindow. It keeps 20,000 tokens for the summary and 13,000 as a
// margin. Measured with claude 2.1.357: a window of 400,000 compacts at 367,000, and one of 433,000 at 400,000.
const CLAUDE_WINDOW_RESERVE_TOKENS = 33_000;
const CLAUDE_AUTO_COMPACT_WINDOW = COMPACT_AT_TOKENS + CLAUDE_WINDOW_RESERVE_TOKENS;

// Effective context limit for a conversation: the smaller of the model's real window and the configured compaction
// limit, or the model window unchanged when no compaction limit is configured for that provider.
function effectiveContextWindow(modelWindow: number | undefined, compactAtTokens?: number): number | undefined {
    if (modelWindow === undefined || !Number.isFinite(modelWindow) || modelWindow <= 0) {
        return undefined;
    }

    if (compactAtTokens === undefined || !Number.isFinite(compactAtTokens) || compactAtTokens <= 0) {
        return modelWindow;
    }

    return Math.min(modelWindow, compactAtTokens);
}

// Returns the compaction token limit CloudBot always enforces for a provider, or undefined when the CLI keeps its own limit.
function compactionLimitForProvider(provider: ProviderAccountId): number | undefined {
    const baseProvider = baseProviderOf(provider);

    if (baseProvider === 'claude' || baseProvider === 'chatgpt') {
        return COMPACT_AT_TOKENS;
    }

    return undefined;
}

export { CLAUDE_AUTO_COMPACT_WINDOW, COMPACT_AT_TOKENS, compactionLimitForProvider, effectiveContextWindow };
