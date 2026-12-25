import {
    AI_MEMORY_AUTO_ALLOWED_FULL_NAMES,
    inspectProtectedMemoryMutation,
    readAiMemoryToolName,
    toAiMemoryToolFullName,
} from '../../shared/aiMemory.ts';
import type { ToolCall } from '../agent/AgentRunner.ts';
import { EMAIL_SEND_TOOL_FULL_NAME, EMAIL_SETUP_TOOL_FULL_NAME } from '../email/emailToolNames.ts';

const GITHUB_WRITE_TOOL_NAME = 'github_write';

// owner-only and always-ask wait for the owner in auto and ask modes; owner-only is elevated.
type ToolCallClass = 'skip' | 'owner-only' | 'always-ask' | 'review';

// Tools that only read, look, hand a result to the owner or edit the bot's own profile, which the owner asks for in the chat. They never need a review.
const SKIP_TOOL_NAMES = new Set([
    'Read',
    'Glob',
    'Grep',
    'LS',
    'TodoWrite',
    'WebSearch',
    // Handing work to a helper does nothing by itself. Each tool call the helper makes is reviewed on its own.
    'Agent',
    'mcp__cloudbot__browser_open',
    'mcp__cloudbot__browser_read',
    'mcp__cloudbot__browser_screenshot',
    'mcp__cloudbot__browser_scroll',
    // A screenshot only looks, and the wheel only moves the view. Desktop clicks, keys and typing are reviewed.
    'mcp__cloudbot__desktop_screenshot',
    'mcp__cloudbot__desktop_scroll',
    'mcp__cloudbot__request_screen',
    // Recording hands the screen to the owner, who does the task. Reading the recording only reads those steps.
    'mcp__cloudbot__screen_record',
    'mcp__cloudbot__screen_recording',
    'mcp__cloudbot__routine_list',
    'mcp__cloudbot__webhook_list',
    'mcp__cloudbot__watch_list',
    // It reads the bot's own audit log and changes nothing.
    'mcp__cloudbot__audit_log',
    'mcp__cloudbot__trigger_list',
    'mcp__cloudbot__request_secret',
    // It asks the owner by itself for each login, with the name of the login and the page. A second card from the review would only repeat it.
    'mcp__cloudbot__browser_fill_login',
    'mcp__cloudbot__share_file',
    'mcp__cloudbot__update_profile',
    'mcp__cloudbot__profile_set_mascot',
    'mcp__cloudbot__browser_allowed_hosts',
    'mcp__cloudbot__browser_remove_host',
    'mcp__cloudbot__app_list',
    // It only reads what an app offers. app_call is reviewed as the tool of the app it runs, see readAppCall.
    'mcp__cloudbot__app_tools',
    'mcp__cloudbot__app_remove',
    'mcp__cloudbot__integration_list',
    'mcp__cloudbot__rule_list',
    // Skills are text the owner already approved, so listing and reading them needs no review.
    'mcp__cloudbot__skill_list',
    'mcp__cloudbot__skill_read',
    // Built-in guides ship in server code and are read-only, so reading one needs no review.
    'mcp__cloudbot__guide_read',
    'mcp__cloudbot__channel_list',
    // They only read the bot's own chat, which the owner already has.
    'mcp__cloudbot__chat_search',
    'mcp__cloudbot__chat_context',
    // The board is the bot's own notes. Moving a task to Blocked tells the owner in the chat, so the move needs no review.
    'mcp__cloudbot__task_add',
    'mcp__cloudbot__task_move',
    'mcp__cloudbot__task_board',
    // The export only shares a copy of the bot's template in the chat, so it needs no review.
    'mcp__cloudbot__bot_export',
    // Listing reads the public gallery and changes nothing, so it needs no review.
    'mcp__cloudbot__gallery_list',
    'mcp__cloudbot__screen_show',
    // It only posts a card. The browser asks the owner for permission after the owner taps the button.
    'mcp__cloudbot__notifications_enable',
    // The same: it posts a card, and the browser removes its own subscription when the owner taps.
    'mcp__cloudbot__notifications_disable',
    // It only sets the line of the owner's own notification at the end of the turn.
    'mcp__cloudbot__notification_text',
    // Listing only reads the names. Adding and removing post a card, and the browser acts only when the owner taps it.
    'mcp__cloudbot__passkey_add',
    'mcp__cloudbot__passkey_list',
    'mcp__cloudbot__passkey_remove',
    // Listing and the usage read the provider status. Connecting only posts the provider list, and the owner signs in on the provider's page.
    'mcp__cloudbot__provider_list',
    'mcp__cloudbot__provider_usage',
    'mcp__cloudbot__provider_connect',
    // The owner asks for a model in the chat. The tool accepts only a model the provider lists, so it never needs a review.
    'mcp__cloudbot__models_set',
    // Reading the choices changes nothing. A helper only starts a turn, and each of its tool calls has its own review.
    'mcp__cloudbot__work_settings_list',
    'mcp__cloudbot__helper_run',
    'mcp__cloudbot__email_status',
    // These only link or unlink a number and post secure forms. No WhatsApp message is ever sent.
    'mcp__cloudbot__whatsapp_connect',
    'mcp__cloudbot__whatsapp_disconnect',
    // Reading the meeting text and stopping the recording send nothing out. Starting it is reviewed like any call.
    'mcp__cloudbot__meeting_record_status',
    'mcp__cloudbot__meeting_record_stop',
    // The memory server runs inside the container and keeps its data there, so these need no review. Other tools of that
    // server are reviewed like any connector. A saved app cannot take the name, see ConnectedApps.
    ...AI_MEMORY_AUTO_ALLOWED_FULL_NAMES,
]);

// Letting the browser reach a private host always needs the owner's approval, whatever the rules say.
// A new outside server, and the tools it brings, always need the owner's approval too.
const ALWAYS_ASK_TOOL_NAMES = new Set([
    // A write through the GitHub proxy, which is not a tool of the model. See ChatService.reviewGithubWrite.
    GITHUB_WRITE_TOOL_NAME,
    // These calls have fixed cards, so an owner always sees the exact mail or mailbox settings.
    EMAIL_SEND_TOOL_FULL_NAME,
    EMAIL_SETUP_TOOL_FULL_NAME,
    'mcp__cloudbot__browser_allow_host',
    'mcp__cloudbot__app_connect',
    // A new bot gets its own workspace and its first instructions, so the owner approves it before it is made.
    'mcp__cloudbot__bot_create',
    // An imported template or instruction draft can make a bot, so the owner approves it first.
    'mcp__cloudbot__bot_import',
    // Pasted instructions become a bot's memory, so the owner approves the whole draft first.
    'mcp__cloudbot__bot_import_text',
    // A gallery template becomes a bot, and a share opens a pull request to a public repository. Each waits for the owner's card.
    'mcp__cloudbot__gallery_install',
    'mcp__cloudbot__gallery_share',
    // A new or changed script runs with a secret, so the owner approves the file that is registered.
    'mcp__cloudbot__integration_create',
    'mcp__cloudbot__integration_update',
    // Rules are permissions, so a change the owner did not ask for waits for the owner.
    'mcp__cloudbot__rule_change',
    // A webhook rule tells the bot what to do on each outside call, and a call sends data out of CloudBot.
    'mcp__cloudbot__webhook_rule_set',
    'mcp__cloudbot__webhook_send',
    // A skill is steps the bot will follow, so the owner reads and approves the whole text, and each removal.
    'mcp__cloudbot__skill_add',
    'mcp__cloudbot__skill_remove',
    // A new channel, a new member and a new manager change who takes part, so the owner approves each one.
    'mcp__cloudbot__channel_create',
    'mcp__cloudbot__channel_add',
    'mcp__cloudbot__channel_set_manager',
    // Removing a member or deleting a channel changes who takes part, and deletes its messages, so the owner approves each one.
    'mcp__cloudbot__channel_remove',
    'mcp__cloudbot__channel_delete',
    // Limits decide how much a turn may spend, so the owner approves each change with its old and new values.
    'mcp__cloudbot__limits_set',
    // A new provider gets the bot's next messages and files, so the owner approves the switch.
    'mcp__cloudbot__provider_use',
    // Auto-improve can propose changes to _rules/ and wiki pages, so the owner approves running it.
    'mcp__memory__memory_auto_improve',
    // Cross-project inbox messages send content outside the bot's own project, so the owner approves them.
    'mcp__memory__memory_message_send',
    // Sends a notification outside CloudBot's own notification flow, so the owner approves it unless requested.
    'PushNotification',
    // Starts a remote cloud agent outside the VPS, so the owner approves it unless requested.
    'RemoteTrigger',
]);

// The tools of the bot itself have fixed names. Any other tool is an outside connector.
const OWN_TOOL_PREFIX = 'mcp__cloudbot__';
// A deleted bot takes its chats and files with it, and a rebuilt container does not bring them back.
const BOT_DELETE_TOOL_NAME = `${OWN_TOOL_PREFIX}bot_delete`;
// Words and stems of a tool name that mean money moves or a place is held. These never run without the owner.
const MONEY_WORDS = new Set(['purchase', 'buy', 'pay', 'charge', 'transfer', 'checkout', 'book', 'booking', 'reserve', 'order']);
const MONEY_STEMS = ['purchase', 'charge', 'transfer', 'checkout', 'reserve'];
const DESKTOP_TYPE_TOOL_NAME = `${OWN_TOOL_PREFIX}desktop_type`;

// A word in a tool name that means a message goes out, money moves or a place is held.
const ALWAYS_ASK_WORDS = new Set([
    'send',
    'reply',
    'post',
    'publish',
    'tweet',
    'email',
    'purchase',
    'buy',
    'pay',
    'charge',
    'transfer',
    'checkout',
    'book',
    'booking',
    'reserve',
    'order',
]);

// Stems that also catch one word names such as sendmessage or plurals such as sends.
// Short words such as pay, book and order stay out, because payload and bookmark start with them.
const ALWAYS_ASK_STEMS = ['send', 'reply', 'publish', 'tweet', 'email', 'purchase', 'charge', 'transfer', 'checkout', 'reserve'];

const MAIL_COMMAND_PATTERN = /\b(sendmail|mailx?|msmtp|ssmtp|swaks)\b/i;
const CURL_COMMAND_PATTERN = /\bcurl\b/i;
// Flags that send a body or change the method, also inside combined short flags such as -sd.
const CURL_BODY_FLAG_PATTERN = /\s-[a-zA-Z]*[dFTX]|\s--(data|form|upload-file|json|request)/;
const WGET_COMMAND_PATTERN = /\bwget\b/i;
const WGET_POST_FLAG_PATTERN = /\s--(post|method)/;
// PowerShell cmdlets that send HTTP bodies or mail out of the host.
const POWERSHELL_WEB_COMMAND_PATTERN = /\b(invoke-restmethod|invoke-webrequest)\b/i;
const POWERSHELL_BODY_FLAG_PATTERN = /\s-(body|infile|method|form)\b/i;
const POWERSHELL_MAIL_COMMAND_PATTERN = /\bsend-mailmessage\b/i;
// Built-in shell tools that execute a command string from input.command.
const SHELL_TOOL_NAMES = new Set(['Bash', 'PowerShell']);
// The patterns above are linear, but a very long command is not worth scanning and goes to the owner.
const MAX_SCANNED_COMMAND_LENGTH = 10_000;

function isOutboundCommand(command: string): boolean {
    if (command.length > MAX_SCANNED_COMMAND_LENGTH) {
        return true;
    }

    const isCurlWithBody = CURL_COMMAND_PATTERN.test(command) && CURL_BODY_FLAG_PATTERN.test(command);

    const isWgetPost = WGET_COMMAND_PATTERN.test(command) && WGET_POST_FLAG_PATTERN.test(command);

    const isPowerShellWeb = POWERSHELL_WEB_COMMAND_PATTERN.test(command) && POWERSHELL_BODY_FLAG_PATTERN.test(command);

    return isCurlWithBody || isWgetPost || isPowerShellWeb || MAIL_COMMAND_PATTERN.test(command) || POWERSHELL_MAIL_COMMAND_PATTERN.test(command);
}

function splitIntoWords(toolName: string): string[] {
    const spaced = toolName.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
    const words = spaced.toLowerCase()
        .split(/[^a-z0-9]+/);

    return words.filter(word => word !== '');
}

function readCommand(input: unknown): string {
    const command = (input as { command?: unknown } | null)?.command;

    return typeof command === 'string' ? command : '';
}

function readTypedText(input: unknown): string {
    const text = (input as { text?: unknown } | null)?.text;

    return typeof text === 'string' ? text : '';
}

function isSensitiveWord(word: string): boolean {
    const singular = word.endsWith('s') ? word.slice(0, -1) : word;
    const isKnownWord = ALWAYS_ASK_WORDS.has(word) || ALWAYS_ASK_WORDS.has(singular);

    return isKnownWord || ALWAYS_ASK_STEMS.some(stem => word.startsWith(stem));
}

function isMoneyWord(word: string): boolean {
    const singular = word.endsWith('s') ? word.slice(0, -1) : word;
    const isKnownWord = MONEY_WORDS.has(word) || MONEY_WORDS.has(singular);

    return isKnownWord || MONEY_STEMS.some(stem => word.startsWith(stem));
}

function isNonDryRunForgetSweep(call: ToolCall, bareMemoryTool: string): boolean {
    if (bareMemoryTool !== 'memory_forget_sweep') {
        return false;
    }

    const record = typeof call.input === 'object' && call.input !== null ? call.input as Record<string, unknown> : {};
    const nested = record.Arguments ?? record.arguments;
    const args = call.toolName === 'call_mcp_tool' && typeof nested === 'object' && nested !== null
        ? nested as Record<string, unknown>
        : record;

    return args.dry_run !== true;
}

function classifyToolCall(call: ToolCall): ToolCallClass {
    if (call.toolName === BOT_DELETE_TOOL_NAME) {
        return 'owner-only';
    }

    const bareMemoryTool = readAiMemoryToolName(call.toolName, call.input);
    const canonicalMemoryTool = bareMemoryTool === undefined ? undefined : toAiMemoryToolFullName(bareMemoryTool);

    if (
        ALWAYS_ASK_TOOL_NAMES.has(call.toolName)
        || (canonicalMemoryTool !== undefined && ALWAYS_ASK_TOOL_NAMES.has(canonicalMemoryTool))
    ) {
        return 'always-ask';
    }

    // Changes to _rules/ or owner profile pages, and non-dry-run forget sweeps, always require owner approval.
    if (
        inspectProtectedMemoryMutation(call.toolName, call.input).isProtected
        || (bareMemoryTool !== undefined && isNonDryRunForgetSweep(call, bareMemoryTool))
    ) {
        return 'always-ask';
    }

    if (SKIP_TOOL_NAMES.has(call.toolName)) {
        return 'skip';
    }

    const command = readCommand(call.input);
    // Text typed on the desktop can go into a terminal, so it is read like a command too.
    const desktopText = call.toolName === DESKTOP_TYPE_TOOL_NAME ? readTypedText(call.input) : '';

    if (isOutboundCommand(desktopText)) {
        return 'always-ask';
    }

    if (SHELL_TOOL_NAMES.has(call.toolName) && isOutboundCommand(command)) {
        return 'always-ask';
    }

    // Built-in tools and the bot's own tools are class review: bot-own tools run, others ask in auto and ask modes.
    if (!call.toolName.startsWith('mcp__') || call.toolName.startsWith(OWN_TOOL_PREFIX)) {
        return 'review';
    }

    // The server segment names a product, such as postgres or bookstack, and says nothing about what the tool does.
    const toolSegment = call.toolName.split('__')
        .slice(2)
        .join('__');
    const words = splitIntoWords(toolSegment);

    if (words.some(isMoneyWord)) {
        return 'owner-only';
    }

    const isSensitive = words.some(isSensitiveWord);

    return isSensitive ? 'always-ask' : 'review';
}

function requiresMemoryApproval(call: ToolCall): boolean {
    return readAiMemoryToolName(call.toolName, call.input) !== undefined && classifyToolCall(call) === 'always-ask';
}

export { GITHUB_WRITE_TOOL_NAME, classifyToolCall, isOutboundCommand, requiresMemoryApproval };
export type { ToolCallClass };
