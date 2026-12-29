const AGENT_PATH = '/usr/local/bin:/usr/bin:/bin';
const DUMMY_API_KEY = 'cloudbot-key-proxy';
const AGENT_CLAUDE_ACCOUNT_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])?$/;

function validateAgentUser(user: string): void {
    if (!/^[a-z_][a-z0-9_-]*$/.test(user)) {
        throw new Error('Invalid agent user.');
    }
}

// Only per-account config folders directly inside the agent user's own home may pass through sudo.
function isValidAgentClaudeConfigDir(user: string, configDir: string): boolean {
    const prefix = `/home/${user}/.cloudbot-claude-`;

    if (!configDir.startsWith(prefix)) {
        return false;
    }

    const slug = configDir.slice(prefix.length);

    return AGENT_CLAUDE_ACCOUNT_SLUG.test(slug) && !slug.includes('--');
}

// The extra variables come last. sudo keeps only the names listed in its env_keep, so a new name needs one there too.
function buildAgentEnvironment(user: string, environment?: Record<string, string>, extraEnvironment?: Record<string, string>): Record<string, string> {
    const proxyUrl = environment?.ANTHROPIC_BASE_URL;
    const proxyEnvironment = proxyUrl
        ? { ANTHROPIC_BASE_URL: proxyUrl, ANTHROPIC_API_KEY: DUMMY_API_KEY }
        : {};
    const configDir = environment?.CLAUDE_CONFIG_DIR;
    const configDirEnvironment = configDir !== undefined && isValidAgentClaudeConfigDir(user, configDir)
        ? { CLAUDE_CONFIG_DIR: configDir }
        : {};

    // The image ships the CLI, so it never updates itself. The updater would write to the bot's home.
    return { HOME: `/home/${user}`, PATH: AGENT_PATH, DISABLE_AUTOUPDATER: '1', ...configDirEnvironment, ...proxyEnvironment, ...extraEnvironment };
}

export { buildAgentEnvironment, isValidAgentClaudeConfigDir, validateAgentUser };
