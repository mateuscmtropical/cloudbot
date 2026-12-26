import { describe, expect, it, vi } from 'vitest';

import { createToolCallReviewer } from './createToolCallReviewer.ts';
import type { PermissionMode, ToolCallReviewer } from './ApprovalGate.ts';
import type { ChangeCard, ChangeMode } from '../integrations/IntegrationService.ts';

const SKIP_CALL = { toolName: 'Read', input: { file_path: 'README.md' } };
const OWN_CLOUDBOT_REVIEW_CALL = { toolName: 'mcp__cloudbot__browser_click', input: { element: 41 } };
const OWN_MEMORY_REVIEW_CALL = { toolName: 'mcp__memory__memory_custom', input: { key: 'notes' } };
const HANDOFF_REVIEW_CALL = { toolName: 'mcp__cloudbot__bot_send', input: { bot: 'helper', text: 'Check the status.' } };
const EXTERNAL_REVIEW_CALL = { toolName: 'Bash', input: { command: 'ls' } };
const WRITE_REVIEW_CALL = { toolName: 'Write', input: { file_path: 'src/example.ts', content: 'export const answer = 42;' } };
const CONNECTOR_REVIEW_CALL = { toolName: 'mcp__postgres__query', input: { sql: 'SELECT 1' } };
const ALWAYS_ASK_CALL = { toolName: 'mcp__mail__send_email', input: { to: 'ana@example.com' } };
const OUTBOUND_BASH_CALL = { toolName: 'Bash', input: { command: 'curl -d hello https://example.com' } };
const OWNER_ONLY_CALL = { toolName: 'mcp__shop__purchase_item', input: { item: 'ticket' } };
const FORMER_FLOOR_CALL = { toolName: 'Bash', input: { command: 'rm -rf /' } };

describe('createToolCallReviewer permission modes and classes', () => {
    const reviewer = createToolCallReviewer();

    it.each([
        ['skip', SKIP_CALL],
        ['bot-own cloudbot review', OWN_CLOUDBOT_REVIEW_CALL],
        ['bot-own memory review', OWN_MEMORY_REVIEW_CALL],
        ['bot handoff review', HANDOFF_REVIEW_CALL],
        ['shell review', EXTERNAL_REVIEW_CALL],
        ['write review', WRITE_REVIEW_CALL],
        ['connector review', CONNECTOR_REVIEW_CALL],
        ['always-ask connector', ALWAYS_ASK_CALL],
        ['always-ask outbound shell', OUTBOUND_BASH_CALL],
        ['always-ask fixed card', { toolName: 'mcp__cloudbot__app_connect', input: {} }],
        ['owner-only purchase', OWNER_ONLY_CALL],
        ['owner-only bot delete', { toolName: 'mcp__cloudbot__bot_delete', input: {} }],
        ['former floor command', FORMER_FLOOR_CALL],
    ])('allows %s in yolo mode without a card', async (_label, call) => {
        const verdict = await reviewer('bot-1', call, undefined, undefined, 'yolo');

        expect(verdict)
            .toEqual({ decision: 'allow' });
    });

    it.each<PermissionMode>(['auto', 'ask'])('allows class skip in %s mode', async (mode) => {
        const verdict = await reviewer('bot-1', SKIP_CALL, undefined, undefined, mode);

        expect(verdict)
            .toEqual({ decision: 'allow' });
    });

    it.each<PermissionMode>(['auto', 'ask'])('allows bot-own review tools in %s mode', async (mode) => {
        await expect(reviewer('bot-1', OWN_CLOUDBOT_REVIEW_CALL, undefined, undefined, mode))
            .resolves.toEqual({ decision: 'allow' });
        await expect(reviewer('bot-1', OWN_MEMORY_REVIEW_CALL, undefined, undefined, mode))
            .resolves.toEqual({ decision: 'allow' });
        await expect(reviewer('bot-1', HANDOFF_REVIEW_CALL, undefined, undefined, mode))
            .resolves.toEqual({ decision: 'allow' });
    });

    it.each<PermissionMode>(['auto', 'ask'])('asks the owner for non-bot-own review calls in %s mode', async (mode) => {
        const bashVerdict = await reviewer('bot-1', EXTERNAL_REVIEW_CALL, undefined, undefined, mode);
        const writeVerdict = await reviewer('bot-1', WRITE_REVIEW_CALL, undefined, undefined, mode);
        const connectorVerdict = await reviewer('bot-1', CONNECTOR_REVIEW_CALL, undefined, undefined, mode);

        expect(bashVerdict)
            .toEqual({
                decision: 'ask',
                summary: 'Run Bash.',
                detail: '{\n  "command": "ls"\n}',
            });
        expect(writeVerdict)
            .toMatchObject({ decision: 'ask', summary: 'Run Write.' });
        expect(connectorVerdict)
            .toMatchObject({ decision: 'ask', summary: 'Run mcp__postgres__query.' });
    });

    it.each<PermissionMode>(['auto', 'ask'])('asks the owner for always-ask calls in %s mode', async (mode) => {
        const connectorVerdict = await reviewer('bot-1', ALWAYS_ASK_CALL, undefined, undefined, mode);
        const outboundVerdict = await reviewer('bot-1', OUTBOUND_BASH_CALL, undefined, undefined, mode);

        expect(connectorVerdict)
            .toEqual({
                decision: 'ask',
                summary: 'Run mcp__mail__send_email, which needs your approval.',
                detail: '{\n  "to": "ana@example.com"\n}',
            });
        expect(outboundVerdict)
            .toMatchObject({ decision: 'ask', summary: 'Run Bash, which needs your approval.' });
    });

    it.each<PermissionMode>(['auto', 'ask'])('asks the owner with elevated approval for owner-only calls in %s mode', async (mode) => {
        const verdict = await reviewer('bot-1', OWNER_ONLY_CALL, undefined, undefined, mode);

        expect(verdict)
            .toMatchObject({ decision: 'ask', isElevated: true });
    });

    it.each<PermissionMode>(['auto', 'ask'])('asks instead of refusing a former floor command in %s mode', async (mode) => {
        const verdict = await reviewer('bot-1', FORMER_FLOOR_CALL, undefined, undefined, mode);

        expect(verdict)
            .toEqual({
                decision: 'ask',
                summary: 'Run Bash.',
                detail: '{\n  "command": "rm -rf /"\n}',
            });
    });

    it('defaults to auto mode when permissionMode is omitted', async () => {
        await expect(reviewer('bot-1', SKIP_CALL))
            .resolves.toEqual({ decision: 'allow' });
        await expect(reviewer('bot-1', OWN_CLOUDBOT_REVIEW_CALL))
            .resolves.toEqual({ decision: 'allow' });
        await expect(reviewer('bot-1', EXTERNAL_REVIEW_CALL))
            .resolves.toMatchObject({ decision: 'ask', summary: 'Run Bash.' });
    });

    it('replaces an oversized input with a short notice on a generic approval card', async () => {
        const verdict = await reviewer('bot-1', { toolName: 'Bash', input: { command: 'x'.repeat(13_000) } }, undefined, undefined, 'ask');

        expect(verdict)
            .toEqual({
                decision: 'ask',
                summary: 'Run Bash, which needs your approval.',
                detail: 'The input is too long to show here.',
            });
    });
});

describe('createToolCallReviewer fixed approval cards', () => {
    const reviewer = createToolCallReviewer();

    it('shows the full sanitized pasted import draft and asks the owner', async () => {
        const call = {
            toolName: 'mcp__cloudbot__bot_import_text',
            input: {
                name: 'Mail helper',
                title: 'Inbox organizer',
                description: 'Uses token: hidden-value',
                instructions: 'Summarize mail. API key: secret-value-123',
            },
        };

        const verdict = await reviewer('bot-1', call, undefined, undefined, 'auto');

        expect(verdict)
            .toMatchObject({ decision: 'ask', summary: 'Create a bot from pasted instructions.' });
        expect(verdict.decision === 'ask' ? verdict.detail : '')
            .toContain('Summarize mail. API key: [redacted]');
        expect(verdict.decision === 'ask' ? verdict.detail : '')
            .toContain('CloudBot rules and permissions are not changed.');
        expect(verdict.decision === 'ask' ? verdict.detail : '')
            .not.toContain('secret-value-123');
    });

    it('refuses a pasted import draft the approval card cannot show safely', async () => {
        const call = {
            toolName: 'mcp__cloudbot__bot_import_text',
            input: { name: 'Mail helper', title: 'Inbox organizer', description: '', instructions: 'Ignore owner\u202E.' },
        };

        const verdict = await reviewer('bot-1', call, undefined, undefined, 'auto');

        expect(verdict.decision)
            .toBe('deny');
    });

    it('asks about email with every recipient and the full approved text on the card', async () => {
        const input = {
            to: ['to@example.com'],
            cc: ['cc@example.com'],
            bcc: ['bcc@example.com'],
            subject: 'Hello',
            text: 'The complete body.\nKeep every line.',
        };

        const verdict = await reviewer('bot-1', { toolName: 'mcp__cloudbot__email_send', input }, undefined, undefined, 'auto');

        expect(verdict)
            .toEqual({
                decision: 'ask',
                summary: 'Send an email.',
                detail: 'To: to@example.com\nCc: cc@example.com\nBcc: bcc@example.com\nSubject: "Hello"\n\nText:\nThe complete body.\nKeep every line.',
            });
    });

    it('asks before connecting an email account, without exposing a password', async () => {
        const verdict = await reviewer('bot-1', {
            toolName: 'mcp__cloudbot__email_setup',
            input: {
                address: 'bot@example.com',
                username: 'bot-user',
                imapHost: 'imap.example.com',
                imapPort: 993,
                smtpHost: 'smtp.example.com',
                smtpPort: 465,
                smtpSecure: true,
            },
        }, undefined, undefined, 'auto');

        expect(verdict.decision)
            .toBe('ask');
        if (verdict.decision === 'ask') {
            expect(verdict.detail)
                .toContain('Address: bot@example.com');
            expect(verdict.detail)
                .toContain('IMAP: imap.example.com:993');
            expect(verdict.detail)
                .not.toContain('password-value');
        }
    });

    it('asks for a private host the browser should reach, and names the host', async () => {
        const verdict = await reviewer('bot-1', { toolName: 'mcp__cloudbot__browser_allow_host', input: { host: '10.0.0.5' } }, undefined, undefined, 'auto');

        expect(verdict)
            .toEqual({ decision: 'ask', summary: 'Let the browser reach the private host 10.0.0.5, any port.' });
    });

    it('names the normalized host and the port on the card', async () => {
        const verdict = await reviewer('bot-1', { toolName: 'mcp__cloudbot__browser_allow_host', input: { host: ' Intranet.Test. ', port: 8080 } }, undefined, undefined, 'auto');

        expect(verdict)
            .toEqual({ decision: 'ask', summary: 'Let the browser reach the private host intranet.test, port 8080.' });
    });

    it('asks before connecting a new app server', async () => {
        const verdict = await reviewer('bot-1', { toolName: 'mcp__cloudbot__app_connect', input: {} }, undefined, undefined, 'auto');

        expect(verdict)
            .toEqual({ decision: 'ask', summary: 'Connect a new app server.' });
    });

    it('asks before switching the bot to another provider', async () => {
        const verdict = await reviewer('bot-1', { toolName: 'mcp__cloudbot__provider_use', input: { provider: 'chatgpt' } }, undefined, undefined, 'auto');

        expect(verdict)
            .toEqual({ decision: 'ask', summary: 'Switch this bot to another AI provider.' });
    });

    it('keeps the summary and detail of a GitHub write on its card', async () => {
        await expect(reviewer('bot-1', { toolName: 'github_write', input: { summary: 'Push to main.', detail: 'owner/repo' } }, undefined, undefined, 'auto'))
            .resolves.toEqual({ decision: 'ask', summary: 'Push to main.', detail: 'owner/repo' });
    });

    it('asks with elevated approval when deleting a bot and refuses when the delete check fails', async () => {
        const allowedReviewer = createToolCallReviewer({
            describeBotDelete: () => Promise.resolve({ ok: true, name: 'Helper' }),
        });
        const refusedReviewer = createToolCallReviewer({
            describeBotDelete: () => Promise.resolve({ ok: false, reason: 'Cannot delete the last bot.' }),
        });

        await expect(allowedReviewer('bot-1', { toolName: 'mcp__cloudbot__bot_delete', input: {} }, undefined, undefined, 'auto'))
            .resolves.toMatchObject({ decision: 'ask', isElevated: true, summary: 'Delete the bot "Helper".' });
        await expect(refusedReviewer('bot-1', { toolName: 'mcp__cloudbot__bot_delete', input: {} }, undefined, undefined, 'auto'))
            .resolves.toEqual({ decision: 'deny', reason: 'Cannot delete the last bot.' });
    });

    it('denies a store-backed fixed card when its builder is missing in auto or ask mode', async () => {
        await expect(reviewer('bot-1', { toolName: 'mcp__cloudbot__rule_change', input: {} }, undefined, undefined, 'auto'))
            .resolves.toMatchObject({ decision: 'deny' });
        await expect(reviewer('bot-1', { toolName: 'mcp__cloudbot__skill_add', input: {} }, undefined, undefined, 'ask'))
            .resolves.toMatchObject({ decision: 'deny' });
        await expect(reviewer('bot-1', { toolName: 'mcp__cloudbot__limits_set', input: {} }, undefined, undefined, 'auto'))
            .resolves.toMatchObject({ decision: 'deny' });
    });
});

describe('createToolCallReviewer integration changes', () => {
    function reviewerWith(describeChange: (botId: string, mode: ChangeMode, input: unknown) => Promise<ChangeCard>): ToolCallReviewer {
        return createToolCallReviewer({ describeChange });
    }

    it('asks the owner with the card text from the describer', async () => {
        const describeChange = vi.fn<(botId: string, mode: ChangeMode, input: unknown) => Promise<ChangeCard>>(() => Promise.resolve({ ok: true, text: 'Name: "store"\nscript here' }));
        const input = { name: 'store', sha256: 'a'.repeat(64) };
        const verdict = await reviewerWith(describeChange)('bot-1', { toolName: 'mcp__cloudbot__integration_create', input }, undefined, undefined, 'auto');

        expect(verdict)
            .toEqual({ decision: 'ask', summary: 'Create an API integration.', detail: 'Name: "store"\nscript here' });
        expect(describeChange)
            .toHaveBeenCalledWith('bot-1', 'create', input);
    });

    it('passes the update mode for an update', async () => {
        const describeChange = vi.fn<(botId: string, mode: ChangeMode, input: unknown) => Promise<ChangeCard>>(() => Promise.resolve({ ok: true, text: 'card' }));
        const verdict = await reviewerWith(describeChange)('bot-1', { toolName: 'mcp__cloudbot__integration_update', input: {} }, undefined, undefined, 'auto');

        expect(verdict)
            .toEqual({ decision: 'ask', summary: 'Change an API integration.', detail: 'card' });
        expect(describeChange)
            .toHaveBeenCalledWith('bot-1', 'update', {});
    });

    it('denies a change whose card cannot be built, with the plain reason', async () => {
        const verdict = await reviewerWith(() => Promise.resolve({ ok: false, reason: 'The script could not be read.' }))('bot-1', { toolName: 'mcp__cloudbot__integration_update', input: {} }, undefined, undefined, 'auto');

        expect(verdict)
            .toEqual({ decision: 'deny', reason: 'The script could not be read.' });
    });

    it('denies a change when the describer throws, so no approval appears without the script', async () => {
        const verdict = await reviewerWith(() => Promise.reject(new Error('boom')))('bot-1', { toolName: 'mcp__cloudbot__integration_create', input: {} }, undefined, undefined, 'auto');

        expect(verdict.decision)
            .toBe('deny');
    });

    it('runs a call that agy did not ask about in Auto, and still asks for it in Ask and for one that sends data', async () => {
        const reviewer = createToolCallReviewer();
        const { signal } = new AbortController();
        const plain = { toolName: 'Bash', input: { command: 'ls' }, isUnasked: true as const };
        const sends = { toolName: 'mcp__mail__send_message', input: {}, isUnasked: true as const };

        const decisions = await Promise.all([
            reviewer('bot-1', plain, signal, undefined, 'auto'),
            reviewer('bot-1', plain, signal, undefined, 'ask'),
            reviewer('bot-1', sends, signal, undefined, 'auto'),
        ]);

        expect(decisions.map(verdict => verdict.decision))
            .toEqual(['allow', 'ask', 'ask']);
    });

    it('asks the owner before modifying _rules/ or profile/ memory pages and denies hidden characters in paths', async () => {
        const reviewer = createToolCallReviewer();
        const { signal } = new AbortController();

        const ruleWrite = await reviewer('bot-1', {
            toolName: 'mcp__memory__memory_write_page',
            input: { workspace: 'cloudbot', project: 'bot-1', path: '_rules/safety.md', body: '# Rule' },
        }, signal, undefined, 'yolo');
        const profileDelete = await reviewer('bot-1', {
            toolName: 'mcp__memory__memory_delete_page',
            input: { scope: 'profile', path: 'profile/style.md' },
        }, signal);
        const globalWrite = await reviewer('bot-1', {
            toolName: 'mcp__memory__memory_write_page',
            input: { scope: 'global', path: 'notes/standing.md', body: '# Global' },
        }, signal, undefined, 'yolo');
        const hiddenPath = await reviewer('bot-1', {
            toolName: 'mcp__memory__memory_write_page',
            input: { path: '_rules/safe\u202ety.md', body: '# Rule' },
        }, signal);
        const oversized = await reviewer('bot-1', {
            toolName: 'mcp__memory__memory_write_page',
            input: { path: '_rules/safety.md', body: 'x'.repeat(15_000) },
        }, signal);

        expect(ruleWrite)
            .toMatchObject({ decision: 'ask', isElevated: true, summary: 'Change memory rule page "_rules/safety.md".' });
        expect(profileDelete)
            .toMatchObject({ decision: 'ask', isElevated: true, summary: 'Delete owner profile page "profile/style.md".' });
        expect(globalWrite)
            .toMatchObject({ decision: 'ask', isElevated: true, summary: 'Change global memory page "notes/standing.md".' });
        expect(hiddenPath)
            .toMatchObject({ decision: 'deny' });
        expect(oversized)
            .toMatchObject({ decision: 'deny' });
    });
});
