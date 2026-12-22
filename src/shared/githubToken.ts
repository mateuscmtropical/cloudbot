// The GitHub card of Connect apps. It is no connected app: the bot uses git and gh with a token from the vault. The bot
// may name a custom app "github", so the card has a longer name of its own.
const GITHUB_SERVER_NAME = 'github-account';
const GITHUB_SITE = 'https://github.com';

// What the owner's page may know about the GitHub token of a bot. The value never leaves the vault.
interface GithubTokenStatus {
    isSaved: boolean;
}

export { GITHUB_SERVER_NAME, GITHUB_SITE };
export type { GithubTokenStatus };
