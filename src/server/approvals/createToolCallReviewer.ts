import { z } from 'zod/v4';

import { inspectProtectedMemoryMutation } from '../../shared/aiMemory.ts';
import type { ToolCall } from '../agent/AgentRunner.ts';
import { BOT_CREATE_SHAPE, BOT_CREATE_TOOL_FULL_NAME } from '../bots/createBotTool.ts';
import { BOT_IMPORT_TEXT_TOOL_FULL_NAME, BOT_IMPORT_TOOL_FULL_NAME } from '../bots/createBotTemplateTools.ts';
import { describeBotImportDraft } from '../bots/externalBotImport.ts';
import { GALLERY_INSTALL_TOOL_FULL_NAME, GALLERY_SHARE_TOOL_FULL_NAME } from '../bots/createGalleryTools.ts';
import { hasHiddenCode } from '../text/isHiddenCode.ts';
import { GITHUB_WRITE_TOOL_NAME, classifyToolCall, requiresMemoryApproval } from './classifyToolCall.ts';
import type { ToolCallReviewer, ToolCallVerdict } from './ApprovalGate.ts';
import { normalizeHost } from '../desktop/browserHost.ts';
import type { ChangeCard, ChangeMode } from '../integrations/IntegrationService.ts';
import { EMAIL_SEND_TOOL_FULL_NAME, EMAIL_SETUP_TOOL_FULL_NAME } from '../email/emailToolNames.ts';
import { describeEmailSend, describeEmailSetup } from '../email/emailApproval.ts';

// The input of browser_allow_host, as the card reads it. Both fields come from the model, so they are checked.
interface AllowHostInput {
    host?: unknown;
    port?: unknown;
}

interface ToolCallReviewerOptions {
    // Builds the approval card of an integration create or update: the whole script, the secret's site and the hash.
    // A change whose card cannot be built is refused, so the owner never approves a change without its script.
    describeChange?: ((botId: string, mode: ChangeMode, input: unknown) => Promise<ChangeCard>) | undefined;
    // Builds the verdict of a rule change: the card with the rule text, or a refusal. Rules are permissions, so the owner approves each one.
    describeRuleChange?: ((botId: string, input: unknown) => Promise<ToolCallVerdict>) | undefined;
    describeBotImport?: ((botId: string, input: unknown) => Promise<ToolCallVerdict>) | undefined;
    // The gallery install card shows the whole template, and the share card shows the exact file of the pull request.
    describeGalleryInstall?: ((botId: string, input: unknown) => Promise<ToolCallVerdict>) | undefined;
    describeGalleryShare?: ((botId: string) => Promise<ToolCallVerdict>) | undefined;
    // Checks a bot deletion: the name for the card, or the reason the delete is refused, such as the last bot.
    describeBotDelete?: ((botId: string) => Promise<BotDeleteCheck>) | undefined;
    // Builds the card of a limit change, with the old and new value of each limit.
    describeLimitChange?: ((botId: string, input: unknown) => Promise<ToolCallVerdict>) | undefined;
    // Builds the verdict of a skill change: the card with the whole skill text, or a refusal.
    describeSkillChange?: ((botId: string, change: 'add' | 'remove', input: unknown) => Promise<ToolCallVerdict>) | undefined;
    // Email cards show the complete message or mailbox settings. Invalid or oversized cards are refused.
    describeEmailSend?: (input: unknown) => ToolCallVerdict;
    describeEmailSetup?: (input: unknown) => ToolCallVerdict;
}

interface BotDeleteAllowed {
    ok: true;
    name: string;
}

interface BotDeleteRefused {
    ok: false;
    reason: string;
}

type BotDeleteCheck = BotDeleteAllowed | BotDeleteRefused;

const OWN_TOOL_PREFIXES = ['mcp__cloudbot__', 'mcp__memory__'];
const ALLOW_HOST_TOOL_NAME = 'mcp__cloudbot__browser_allow_host';
const APP_CONNECT_TOOL_NAME = 'mcp__cloudbot__app_connect';
const PROVIDER_USE_TOOL_NAME = 'mcp__cloudbot__provider_use';
const RULE_CHANGE_TOOL_NAME = 'mcp__cloudbot__rule_change';
const BOT_DELETE_TOOL_NAME = 'mcp__cloudbot__bot_delete';
const LIMITS_SET_TOOL_NAME = 'mcp__cloudbot__limits_set';
const SKILL_CHANGES = new Map<string, 'add' | 'remove'>([
    ['mcp__cloudbot__skill_add', 'add'],
    ['mcp__cloudbot__skill_remove', 'remove'],
]);
const BOT_DELETE_DETAIL = 'Its chats, rules, skills, routines, watches, webhooks, secrets, workspace and shared files are removed for good.';
const CHECK_MISSING_VERDICT: ToolCallVerdict = { decision: 'deny', reason: 'This change could not be checked, so it was not approved.' };
const HIDDEN_NAME_REASON = 'The bot name has hidden characters, so the card cannot show it whole.';

interface IntegrationChange {
    mode: ChangeMode;
    summary: string;
}

const INTEGRATION_CHANGES = new Map<string, IntegrationChange>([
    ['mcp__cloudbot__integration_create', { mode: 'create', summary: 'Create an API integration.' }],
    ['mcp__cloudbot__integration_update', { mode: 'update', summary: 'Change an API integration.' }],
]);
// The whole script fits in the card. A longer card is refused, since the gate never cuts the text the owner reads.
const MAX_CARD_CHARS = 12000;
const CHANGE_CHECK_FAILED_REASON = 'The integration change could not be checked, so it was not approved.';

function isBotOwnTool(toolName: string): boolean {
    return OWN_TOOL_PREFIXES.some(prefix => toolName.startsWith(prefix));
}

function readText(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

function describeCallDetail(input: unknown): string | undefined {
    if (input === undefined || input === null) {
        return undefined;
    }

    if (typeof input === 'object' && !Array.isArray(input) && Object.keys(input).length === 0) {
        return undefined;
    }

    const formatted = JSON.stringify(input, null, 2) as string | undefined;

    if (formatted === undefined || formatted === '') {
        return undefined;
    }

    return formatted.length > MAX_CARD_CHARS ? 'The input is too long to show here.' : formatted;
}

function describeReviewCall(call: ToolCall): ToolCallVerdict {
    const detail = describeCallDetail(call.input);

    return { decision: 'ask', summary: `Run ${call.toolName}.`, ...(detail === undefined ? {} : { detail }) };
}

// The card shows the name and the title as JSON strings, so a quote or a hidden character cannot hide in them.
// The instructions are shown whole, after the other two, since the owner approves them.
function describeBotCreate(input: unknown): ToolCallVerdict {
    const parsed = z.object(BOT_CREATE_SHAPE)
        .safeParse(input);

    if (!parsed.success) {
        return { decision: 'deny', reason: 'The bot details are not valid. The name and title must be one short line, and the instructions must not be empty.' };
    }

    const { name, title, instructions } = parsed.data;

    if (hasHiddenCode(name) || hasHiddenCode(title) || hasHiddenCode(instructions)) {
        return { decision: 'deny', reason: 'The bot details have hidden characters, so the card cannot show them whole.' };
    }

    const detail = `Name: ${JSON.stringify(name)}\nTitle: ${JSON.stringify(title)}\nInstructions:\n${instructions}`;

    return { decision: 'ask', summary: 'Create a new bot.', detail };
}

function describeBotDelete(check: BotDeleteCheck): ToolCallVerdict {
    if (!check.ok) {
        return { decision: 'deny', reason: check.reason };
    }

    if (hasHiddenCode(check.name)) {
        return { decision: 'deny', reason: HIDDEN_NAME_REASON };
    }

    return { decision: 'ask', summary: `Delete the bot ${JSON.stringify(check.name)}.`, detail: BOT_DELETE_DETAIL };
}

// The private-host card names the host and port. Other cards name the tool or setting they change.
function describeAlwaysAsk(call: ToolCall): string {
    if (call.toolName !== ALLOW_HOST_TOOL_NAME) {
        if (call.toolName === APP_CONNECT_TOOL_NAME) {
            return 'Connect a new app server.';
        }

        if (call.toolName === PROVIDER_USE_TOOL_NAME) {
            return 'Switch this bot to another AI provider.';
        }

        return `Run ${call.toolName}, which needs your approval.`;
    }

    const input = call.input as AllowHostInput | null;
    const rawHost = typeof input?.host === 'string' ? input.host : '';
    const host = normalizeHost(rawHost) ?? '(unknown)';
    const portText = typeof input?.port === 'number' ? `port ${String(input.port)}` : 'any port';

    return `Let the browser reach the private host ${host}, ${portText}.`;
}

// The owner approves an integration change only with its card. A card that cannot be built, or is too long, is denied.
async function checkIntegrationChange(
    describe: (botId: string, mode: ChangeMode, input: unknown) => Promise<ChangeCard>,
    botId: string,
    change: IntegrationChange,
    input: unknown,
): Promise<ToolCallVerdict> {
    let card: ChangeCard;

    try {
        card = await describe(botId, change.mode, input);
    } catch {
        return { decision: 'deny', reason: CHANGE_CHECK_FAILED_REASON };
    }

    if (!card.ok) {
        return { decision: 'deny', reason: card.reason };
    }

    if (card.text.length > MAX_CARD_CHARS) {
        return { decision: 'deny', reason: 'The script is too long to show the owner whole, so it was not approved.' };
    }

    return { decision: 'ask', summary: change.summary, detail: card.text };
}

function describeProtectedMemoryMutation(call: ToolCall): ToolCallVerdict | undefined {
    const mutation = inspectProtectedMemoryMutation(call.toolName, call.input);

    if (!mutation.isProtected) {
        return undefined;
    }

    const pageLabel = mutation.path === undefined || mutation.path === '' ? '(unspecified page)' : mutation.path;

    if (hasHiddenCode(pageLabel)) {
        return { decision: 'deny', reason: 'The memory page path has hidden characters, so the card cannot show it whole.' };
    }

    const targetKind = mutation.kind === 'profile'
        ? 'owner profile page'
        : mutation.kind === 'global'
            ? 'global memory page'
            : 'memory rule page';
    const actionLabel = mutation.tool === 'memory_delete_page'
        ? 'Delete'
        : mutation.tool === 'memory_restore_page'
            ? 'Restore'
            : 'Change';
    const detail = JSON.stringify(call.input, null, 2);

    if (detail.length > MAX_CARD_CHARS || hasHiddenCode(detail)) {
        return { decision: 'deny', reason: 'The protected memory change cannot be shown in full, so it was not approved.' };
    }

    return {
        decision: 'ask',
        summary: `${actionLabel} ${targetKind} ${JSON.stringify(pageLabel)}.`,
        isElevated: true,
        detail,
    };
}

// The verdict of a call with a fixed card, built from the owner's stores. Most builders also refuse a call that is not valid.
async function readFixedVerdict(options: ToolCallReviewerOptions, botId: string, call: ToolCall): Promise<ToolCallVerdict> {
    const protectedMemoryVerdict = describeProtectedMemoryMutation(call);

    if (protectedMemoryVerdict !== undefined) {
        return protectedMemoryVerdict;
    }

    if (call.toolName === GITHUB_WRITE_TOOL_NAME) {
        const write = call.input as { summary?: unknown; detail?: unknown } | null;
        const detail = readText(write?.detail);

        return { decision: 'ask', summary: readText(write?.summary), ...(detail === '' ? {} : { detail }) };
    }

    if (call.toolName === EMAIL_SEND_TOOL_FULL_NAME) {
        return (options.describeEmailSend ?? describeEmailSend)(call.input);
    }

    if (call.toolName === EMAIL_SETUP_TOOL_FULL_NAME) {
        return (options.describeEmailSetup ?? describeEmailSetup)(call.input);
    }

    if (call.toolName === BOT_CREATE_TOOL_FULL_NAME) {
        return describeBotCreate(call.input);
    }

    // These cards are built by the owner's stores. Without the builder the change is refused, never asked with a generic card.
    if (call.toolName === BOT_IMPORT_TOOL_FULL_NAME) {
        return options.describeBotImport === undefined ? CHECK_MISSING_VERDICT : options.describeBotImport(botId, call.input);
    }

    if (call.toolName === BOT_IMPORT_TEXT_TOOL_FULL_NAME) {
        const detail = describeBotImportDraft(call.input);

        return detail === undefined
            ? { decision: 'deny', reason: 'The imported bot draft is not valid or could not be shown in full.' }
            : { decision: 'ask', summary: 'Create a bot from pasted instructions.', detail };
    }

    if (call.toolName === GALLERY_INSTALL_TOOL_FULL_NAME) {
        return options.describeGalleryInstall === undefined ? CHECK_MISSING_VERDICT : options.describeGalleryInstall(botId, call.input);
    }

    if (call.toolName === GALLERY_SHARE_TOOL_FULL_NAME) {
        return options.describeGalleryShare === undefined ? CHECK_MISSING_VERDICT : options.describeGalleryShare(botId);
    }

    if (call.toolName === RULE_CHANGE_TOOL_NAME) {
        return options.describeRuleChange === undefined ? CHECK_MISSING_VERDICT : options.describeRuleChange(botId, call.input);
    }

    const skillChange = SKILL_CHANGES.get(call.toolName);

    if (skillChange !== undefined) {
        return options.describeSkillChange === undefined ? CHECK_MISSING_VERDICT : options.describeSkillChange(botId, skillChange, call.input);
    }

    if (call.toolName === LIMITS_SET_TOOL_NAME) {
        return options.describeLimitChange === undefined ? CHECK_MISSING_VERDICT : options.describeLimitChange(botId, call.input);
    }

    if (call.toolName === BOT_DELETE_TOOL_NAME) {
        if (options.describeBotDelete === undefined) {
            return CHECK_MISSING_VERDICT;
        }

        const check = await options.describeBotDelete(botId);

        return describeBotDelete(check);
    }

    const change = INTEGRATION_CHANGES.get(call.toolName);

    if (change !== undefined && options.describeChange !== undefined) {
        return checkIntegrationChange(options.describeChange, botId, change, call.input);
    }

    const isNamedFixedTool = call.toolName === ALLOW_HOST_TOOL_NAME
        || call.toolName === APP_CONNECT_TOOL_NAME
        || call.toolName === PROVIDER_USE_TOOL_NAME;
    const detail = isNamedFixedTool ? undefined : describeCallDetail(call.input);

    return { decision: 'ask', summary: describeAlwaysAsk(call), ...(detail === undefined ? {} : { detail }) };
}

// Decides by code only whether a tool call runs or waits for an owner approval card.
// YOLO skips review except for memory operations that always ask.
// A call the CLI did not ask about, from the hook of agy, runs in Auto unless its class always asks.
function createToolCallReviewer(options: ToolCallReviewerOptions = {}): ToolCallReviewer {
    return async (botId, call, _signal, _channelId, permissionMode = 'auto') => {
        if (permissionMode === 'yolo' && !requiresMemoryApproval(call)) {
            return { decision: 'allow' };
        }

        const callClass = classifyToolCall(call);

        if (callClass === 'skip') {
            return { decision: 'allow' };
        }

        if (callClass === 'owner-only') {
            const ownerVerdict = await readFixedVerdict(options, botId, call);

            return ownerVerdict.decision === 'ask' ? { ...ownerVerdict, isElevated: true } : ownerVerdict;
        }

        if (callClass === 'always-ask') {
            return readFixedVerdict(options, botId, call);
        }

        if (isBotOwnTool(call.toolName) || (permissionMode === 'auto' && call.isUnasked === true)) {
            return { decision: 'allow' };
        }

        return describeReviewCall(call);
    };
}

export { createToolCallReviewer };
export type { BotDeleteCheck, ToolCallReviewerOptions };
