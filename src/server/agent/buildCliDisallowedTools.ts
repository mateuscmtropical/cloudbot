// CloudBot layers review and approvals on top of provider built-ins instead of blocking them.
// Only owner-configured rules and the internal permission prompt tool are disallowed.
const CLI_DISALLOWED_TOOLS: string[] = [];

function buildCliDisallowedTools(ownerDisallowedTools: string[]): string[] {
    const disallowedTools = [...new Set([...CLI_DISALLOWED_TOOLS, ...ownerDisallowedTools])];

    return disallowedTools;
}

export { buildCliDisallowedTools, CLI_DISALLOWED_TOOLS };
