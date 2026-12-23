import { describe, expect, it } from 'vitest';

import { buildCliDisallowedTools, CLI_DISALLOWED_TOOLS } from './buildCliDisallowedTools.ts';

describe('CLI_DISALLOWED_TOOLS', () => {
    it('does not block provider built-ins by default', () => {
        expect(CLI_DISALLOWED_TOOLS)
            .toEqual([]);
    });

    it('keeps owner blocks and removes duplicate disallowed names', () => {
        const ownerDisallowedTools = ['Bash(rm:*)', 'CronCreate', 'CronCreate'];

        expect(buildCliDisallowedTools(ownerDisallowedTools))
            .toEqual(['Bash(rm:*)', 'CronCreate']);
    });
});
