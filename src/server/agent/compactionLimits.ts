// The context size where the CLI of a turn compacts the conversation. A model with a smaller context compacts earlier,
// at its own safe point: both CLIs take the lower of the two.
const COMPACT_AT_TOKENS = 400_000;
// The Claude CLI compacts this far below its autoCompactWindow. It keeps 20,000 tokens for the summary and 13,000 as a
// margin. Measured with claude 2.1.357: a window of 400,000 compacts at 367,000, and one of 433,000 at 400,000.
const CLAUDE_WINDOW_RESERVE_TOKENS = 33_000;
const CLAUDE_AUTO_COMPACT_WINDOW = COMPACT_AT_TOKENS + CLAUDE_WINDOW_RESERVE_TOKENS;

export { CLAUDE_AUTO_COMPACT_WINDOW, COMPACT_AT_TOKENS };
