import { describe, expect, it } from 'vitest';

import {
    REDACTED_MARKER,
    SENSITIVE_OUTPUT_OMITTED,
    containsSecretOrSensitiveData,
    findMemoryWriteSecretRefusal,
    isSensitiveToolInput,
    isSensitiveToolName,
    sanitizeTextForMemory,
    sanitizeToolResultForMemory,
    stripProvenanceHeader,
} from './memorySecretFilter.ts';

describe('memorySecretFilter', () => {
    it('omits structured tool output and refuses memory text containing a quoted credential field', () => {
        const sensitive = JSON.stringify({ password: 'demo value' });

        expect(sanitizeToolResultForMemory('Bash', {}, sensitive)?.safeOutput)
            .toBe(SENSITIVE_OUTPUT_OMITTED);
        expect(findMemoryWriteSecretRefusal('mcp__memory__memory_write_page', { path: 'notes/a.md', body: sensitive }))
            .toBeDefined();
        expect(sanitizeToolResultForMemory('mcp__cloudbot__browser_read', {}, 'Page text'))
            .toBeUndefined();
    });

    it('strips CloudBot provenance labels before capture', () => {
        expect(stripProvenanceHeader('⟦from: Owner | 2026-12-25⟧\nDeploy the release'))
            .toBe('Deploy the release');
        expect(stripProvenanceHeader('Plain message without label'))
            .toBe('Plain message without label');
    });

    it.each([
        ['Anthropic key', 'sk-ant-api03-FAKEKEY1234567890abcdef'],
        ['OpenAI key', 'sk-proj-FAKEKEY1234567890abcdef'],
        ['Stripe secret key', 'sk_live_1234567890abcdef1234'],
        ['GitHub PAT', 'ghp_1234567890abcdefghijklmnop'],
        ['Google API key', 'AIzaSyFakeKey1234567890abcdefghi'],
        ['OAuth bearer header', 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123456'],
        ['Private key header', '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----'],
        ['Webhook URL', 'https://bot.example.com/api/webhooks/abc123def456ghi789'],
        ['Password assignment', 'password=SuperSecretValue123'],
        ['Query token after path', 'https://example.com/cb?access_token=abcdef1234567890'],
        ['Query token after slash', 'https://example.com/?token=supersecrettoken12345'],
        ['URL with embedded credentials', 'https://admin:hunter2pass@db.example.com/app'],
    ])('detects and redacts %s in captured text', (_label, secret) => {
        expect(containsSecretOrSensitiveData(secret))
            .toBe(true);

        const sanitized = sanitizeTextForMemory(`Please check ${secret} later.`, 500);

        expect(sanitized.isDropped)
            .toBe(false);
        expect(sanitized.wasRedacted)
            .toBe(true);
        expect(sanitized.text)
            .not.toContain(secret);
        expect(sanitized.text)
            .toContain(REDACTED_MARKER);
    });

    it('detects and masks sensitive SSN numbers in captured text', () => {
        const sanitized = sanitizeTextForMemory('Please check SSN 123-45-6789 later.', 500);

        expect(containsSecretOrSensitiveData('SSN 123-45-6789'))
            .toBe(true);
        expect(sanitized.isDropped)
            .toBe(false);
        expect(sanitized.wasRedacted)
            .toBe(true);
        expect(sanitized.text)
            .not.toContain('123-45-6789');
    });

    it('drops prompts that contain only a secret or empty text', () => {
        expect(sanitizeTextForMemory('   ', 500).isDropped)
            .toBe(true);
        expect(sanitizeTextForMemory('ghp_1234567890abcdefghijklmnop', 500).isDropped)
            .toBe(true);
        expect(sanitizeTextForMemory('⟦from: Owner⟧\n   ', 500).isDropped)
            .toBe(true);
    });

    it('skips capturing ai-memory self calls, sensitive tools and sensitive inputs', () => {
        expect(sanitizeToolResultForMemory('mcp__memory__memory_write_page', { path: 'notes/a.md' }, 'saved'))
            .toBeUndefined();
        expect(sanitizeToolResultForMemory('call_mcp_tool', { ServerName: 'memory', ToolName: 'memory_query', Arguments: {} }, 'hits'))
            .toBeUndefined();
        expect(isSensitiveToolName('mcp__cloudbot__request_secret'))
            .toBe(true);
        expect(isSensitiveToolName('mcp__cloudbot__browser_fill_login'))
            .toBe(true);
        expect(isSensitiveToolName('mcp__cloudbot__bitwarden_lookup'))
            .toBe(true);
        expect(isSensitiveToolName('mcp__cloudbot__whatsapp_read'))
            .toBe(true);
        expect(sanitizeToolResultForMemory('mcp__cloudbot__request_secret', { name: 'STRIPE_KEY' }, 'stored'))
            .toBeUndefined();
        expect(isSensitiveToolInput('Read', { file_path: '/work/.env.local' }))
            .toBe(true);
        expect(isSensitiveToolInput('Bash', { command: 'cat ~/.ssh/id_ed25519' }))
            .toBe(true);
        expect(isSensitiveToolInput('Bash', { command: 'printenv' }))
            .toBe(true);
        expect(sanitizeToolResultForMemory('Read', { file_path: '/work/.env' }, 'FOO=bar'))
            .toBeUndefined();
        expect(sanitizeToolResultForMemory('call_mcp_tool', { ServerName: 'cloudbot', ToolName: 'email_read', Arguments: { id: '42' } }, 'Private email body'))
            .toBeUndefined();
        expect(sanitizeToolResultForMemory('call_mcp_tool', { ServerName: 'cloudbot', ToolName: 'request_secret', Arguments: { name: 'KEY' } }, 'ok'))
            .toBeUndefined();
        expect(sanitizeToolResultForMemory('mcp__cloudbot__app_call', { app: 'gmail', tool: 'read_message', input: { id: '1' } }, 'Inbox text'))
            .toBeUndefined();
        expect(sanitizeToolResultForMemory('mcp__cloudbot__app_call', { app: 'google-gmail-work', tool: 'read_message', input: { id: '2' } }, 'Work inbox text'))
            .toBeUndefined();
        expect(isSensitiveToolName('mcp__google-gmail-work__get_message'))
            .toBe(true);
        expect(sanitizeToolResultForMemory('mcp__google-gmail-work__get_message', { id: '2' }, 'Work inbox text'))
            .toBeUndefined();
        expect(sanitizeToolResultForMemory('call_mcp_tool', { ServerName: 'google-gmail-work', ToolName: 'get_message', Arguments: { id: '2' } }, 'Work inbox text'))
            .toBeUndefined();
        expect(isSensitiveToolName('mcp__google-drive-work__list_files'))
            .toBe(false);
    });

    it('omits tool output when a normal tool prints a secret or sensitive header', () => {
        const leaked = sanitizeToolResultForMemory(
            'Bash',
            { command: 'curl -i http://127.0.0.1:8080/health' },
            'HTTP/1.1 200 OK\nSet-Cookie: session=abc1234567890xyz; HttpOnly\nOK',
        );

        expect(leaked)
            .toEqual({
                includeOutput: true,
                safeOutput: SENSITIVE_OUTPUT_OMITTED,
                wasRedacted: true,
            });

        const clean = sanitizeToolResultForMemory('Bash', { command: 'pnpm test' }, '  42 tests passed  ', 500);

        expect(clean)
            .toEqual({
                includeOutput: true,
                safeOutput: '42 tests passed',
                wasRedacted: false,
            });
    });

    it('refuses MCP memory writes carrying secrets or sensitive numbers across tool name formats', () => {
        expect(findMemoryWriteSecretRefusal('mcp__memory__memory_write_page', {
            path: 'notes/deploy.md',
            body: '# Deploy\nUse ghp_1234567890abcdefghijklmnop for git.',
        }))
            .toContain('appears to contain a secret');

        expect(findMemoryWriteSecretRefusal('mcp__memory__memory_patch_page', {
            path: 'notes/deploy.md',
            replacement: 'Authorization: Bearer fakeTokenValue1234567890',
        }))
            .toContain('appears to contain a secret');

        expect(findMemoryWriteSecretRefusal('call_mcp_tool', {
            ServerName: 'memory',
            ToolName: 'memory_handoff_begin',
            Arguments: { summary: 'API key is sk-proj-FAKEKEY1234567890abcdef' },
        }))
            .toContain('appears to contain a secret');

        expect(findMemoryWriteSecretRefusal('mcp__memory__memory_write_page', {
            path: 'notes/deploy.md',
            body: '# Deploy\nRun pnpm build before restarting the service.',
        }))
            .toBeUndefined();

        expect(findMemoryWriteSecretRefusal('mcp__memory__memory_write_pages_batch', {
            workspace: 'cloudbot',
            project: 'bot-1',
            pages: [{ path: 'notes/a.md', body: 'sk-ant-api03-FAKEKEY1234567890abcdef' }],
        }))
            .toContain('appears to contain a secret');

        expect(findMemoryWriteSecretRefusal('mcp__memory__memory_write_page', {
            tags: Array.from({ length: 250 }, (_, index) => `tag-${String(index)}`),
            path: 'notes/a.md',
            body: 'sk-ant-api03-FAKEKEY1234567890abcdef',
        }))
            .toContain('appears to contain a secret');

        expect(findMemoryWriteSecretRefusal('mcp__memory__memory_query', {
            query: 'sk-proj-FAKEKEY1234567890abcdef',
        }))
            .toBeUndefined();
    });

    it('treats ACP-prefixed sensitive tools, ACP app_call, and browsing helper calls as sensitive', () => {
        expect(sanitizeToolResultForMemory('acp__cloudbot_email_read', {}, 'private email'))
            .toBeUndefined();
        expect(sanitizeToolResultForMemory('acp__mcp_cloudbot_browser_read', {}, 'bank page'))
            .toBeUndefined();
        expect(sanitizeToolResultForMemory('acp__cloudbot-whatsapp_read', {}, 'chat'))
            .toBeUndefined();
        expect(sanitizeToolResultForMemory('acp__cloudbot/desktop_screenshot', {}, 'screen'))
            .toBeUndefined();
        expect(sanitizeToolResultForMemory('acp__cloudbot_app_call', { app: 'gmail', tool: 'read_message' }, 'inbox'))
            .toBeUndefined();
        expect(sanitizeToolResultForMemory('mcp__cloudbot__helper_run', { helper: 'browsing', task: 'check mail' }, 'private page'))
            .toBeUndefined();
        expect(sanitizeToolResultForMemory('call_mcp_tool', {
            ServerName: 'cloudbot',
            ToolName: 'helper_run',
            Arguments: { helper: 'browsing', task: 'open dashboard' },
        }, 'private dashboard'))
            .toBeUndefined();
        expect(sanitizeToolResultForMemory('Agent', { subagent_type: 'browsing', prompt: 'open portal' }, 'portal body'))
            .toBeUndefined();
        expect(sanitizeToolResultForMemory('Task', { subagent_type: 'browsing', prompt: 'open portal' }, 'portal body'))
            .toBeUndefined();
        expect(sanitizeToolResultForMemory('mcp__cloudbot__helper_run', { helper: 'search', task: 'docs' }, 'public docs'))
            .toEqual({
                includeOutput: true,
                safeOutput: 'public docs',
                wasRedacted: false,
            });
    });
});
