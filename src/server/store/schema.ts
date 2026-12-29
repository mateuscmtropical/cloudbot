import { sql } from 'drizzle-orm';
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

import type { MessageBody } from '../../shared/chatTypes.ts';
import { MASCOT_BOLTS, MASCOT_COLOR_NAMES, MASCOT_EYES, MASCOT_SHAPES, MASCOT_WEATHERS } from '../../shared/mascot.ts';
import { CONNECTED_APP_STATUSES } from '../../shared/connectedApps.ts';
import { INTEGRATION_COMMANDS } from '../../shared/integrations.ts';
import { TASK_STATUSES } from '../../shared/taskTypes.ts';
import type { RoutineSchedule } from '../routines/schedule.ts';

import { MESSAGE_ROLES } from './messageRoles.ts';

// The file facts a queued turn needs. The bytes are read back from absolutePath after a restart.
interface StoredUploadRecord {
    id: string;
    name: string;
    absolutePath: string;
    mimeType: string;
    sizeBytes: number;
}

const bots = sqliteTable('bots', {
    id: text('id')
        .primaryKey(),
    name: text('name')
        .notNull(),
    // How freely the bot runs its tools: ask, auto or yolo. Only the owner changes it, in the web app.
    permissionMode: text('permission_mode')
        .notNull()
        .default('auto'),
    title: text('title')
        .notNull(),
    description: text('description')
        .notNull(),
    sessionId: text('session_id'),
    // Set on a side chat of a bot. The row is then a thread: its name is the thread title, and it has its own messages
    // and session. Everything else of the bot (memory, rules, skills, secrets) belongs to the parent. Null for a real bot.
    parentBotId: text('parent_bot_id')
        .references((): AnySQLiteColumn => bots.id, { onDelete: 'cascade' }),
    createdAt: integer('created_at')
        .notNull(),
    // The mascot look. Existing bots get the defaults, new bots get a random look in BotStore.create.
    mascotColor: text('mascot_color', { enum: MASCOT_COLOR_NAMES })
        .notNull()
        .default('blue'),
    mascotShape: text('mascot_shape', { enum: MASCOT_SHAPES })
        .notNull()
        .default('puff'),
    // The resting face. Existing bots keep the arcs they had.
    mascotEyes: text('mascot_eyes', { enum: MASCOT_EYES })
        .notNull()
        .default('smile'),
    mascotWeather: text('mascot_weather', { enum: MASCOT_WEATHERS })
        .notNull()
        .default('auto'),
    mascotBolt: text('mascot_bolt', { enum: MASCOT_BOLTS })
        .notNull()
        .default('down'),
    // Whether a substantial successful turn may end with a proposal for a new skill. The owner turns it off in chat.
    isSkillReviewOn: integer('is_skill_review_on', { mode: 'boolean' })
        .notNull()
        .default(true),
});

// `sequence` is the insertion order and the paging cursor. AUTOINCREMENT keeps
// it increasing even if the newest row is ever deleted.
const messages = sqliteTable('messages', {
    sequence: integer('sequence')
        .primaryKey({ autoIncrement: true }),
    id: text('id')
        .notNull()
        .unique(),
    botId: text('bot_id')
        .notNull()
        .references(() => bots.id, { onDelete: 'cascade' }),
    emailDeliveryId: text('email_delivery_id'),
    emailTaskHandledAt: integer('email_task_handled_at'),
    role: text('role', { enum: MESSAGE_ROLES })
        .notNull(),
    kind: text('kind')
        .notNull(),
    content: text('content', { mode: 'json' })
        .notNull(),
    createdAt: integer('created_at')
        .notNull(),
}, table => [
    index('messages_bot_id')
        .on(table.botId),
    uniqueIndex('messages_email_delivery_id')
        .on(table.emailDeliveryId),
]);

const settings = sqliteTable('settings', {
    key: text('key')
        .primaryKey(),
    value: text('value')
        .notNull(),
});

// Messages waiting for a turn. Lower positions run first, so a resumed turn goes in front.
const turnQueue = sqliteTable('turn_queue', {
    id: text('id')
        .primaryKey(),
    botId: text('bot_id')
        .notNull()
        .references(() => bots.id, { onDelete: 'cascade' }),
    position: integer('position')
        .notNull(),
    // The stored user message this turn answers. Null for a "Continue." turn.
    messageId: text('message_id'),
    text: text('text')
        .notNull(),
    uploads: text('uploads', { mode: 'json' })
        .$type<StoredUploadRecord[]>()
        .notNull(),
    // Routine turns pick the routines model. Rows from before this column were chat turns.
    source: text('source', { enum: ['chat', 'routine', 'checkin', 'webhook', 'bot'] })
        .notNull()
        .default('chat'),
    // The routine that started the turn, so it keeps the routine's own provider after a restart.
    routineId: text('routine_id'),
}, table => [
    index('turn_queue_bot_id')
        .on(table.botId),
]);

// The time a bot's queue resumes after a usage limit. A row exists only while the bot waits.
const turnWaits = sqliteTable('turn_waits', {
    botId: text('bot_id')
        .primaryKey()
        .references(() => bots.id, { onDelete: 'cascade' }),
    resumeAt: integer('resume_at')
        .notNull(),
});

// Rules the owner sets for a bot. Block rules may also name tools the CLI must refuse.
const botRules = sqliteTable('bot_rules', {
    id: text('id')
        .primaryKey(),
    botId: text('bot_id')
        .notNull()
        .references(() => bots.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['allow', 'block'] })
        .notNull(),
    text: text('text')
        .notNull(),
    blockedTools: text('blocked_tools', { mode: 'json' })
        .$type<string[]>()
        .notNull(),
    createdAt: integer('created_at')
        .notNull(),
}, table => [
    index('bot_rules_bot_id')
        .on(table.botId),
]);

// A passkey of the owner. The id is the credential id the authenticator made, and the public key checks each sign-in.
const passkeys = sqliteTable('passkeys', {
    id: text('id')
        .primaryKey(),
    publicKey: text('public_key')
        .notNull(),
    counter: integer('counter')
        .notNull(),
    transports: text('transports', { mode: 'json' })
        .$type<string[]>()
        .notNull(),
    name: text('name')
        .notNull(),
    createdAt: integer('created_at')
        .notNull(),
    lastUsedAt: integer('last_used_at'),
});

// A skill the owner approved for a bot: written steps the bot reads when a task needs them. The server keeps them, not
// the workspace, so the bot cannot change a skill without the owner's card.
const botSkills = sqliteTable('bot_skills', {
    id: text('id')
        .primaryKey(),
    botId: text('bot_id')
        .notNull()
        .references(() => bots.id, { onDelete: 'cascade' }),
    name: text('name')
        .notNull(),
    description: text('description')
        .notNull(),
    text: text('text')
        .notNull(),
    createdAt: integer('created_at')
        .notNull(),
    updatedAt: integer('updated_at')
        .notNull(),
}, table => [
    uniqueIndex('bot_skills_bot_id_name')
        .on(table.botId, table.name),
]);

// A prompt a bot gets on a schedule. `nextRunAt` is in milliseconds since the epoch.
const routines = sqliteTable('routines', {
    id: text('id')
        .primaryKey(),
    botId: text('bot_id')
        .notNull()
        .references(() => bots.id, { onDelete: 'cascade' }),
    name: text('name')
        .notNull(),
    prompt: text('prompt')
        .notNull(),
    schedule: text('schedule', { mode: 'json' })
        .$type<RoutineSchedule>()
        .notNull(),
    isEnabled: integer('is_enabled', { mode: 'boolean' })
        .notNull(),
    // A check-in posts to the owner only when something needs them. A quiet run leaves nothing in the chat.
    isQuiet: integer('is_quiet', { mode: 'boolean' })
        .notNull()
        .default(false),
    nextRunAt: integer('next_run_at')
        .notNull(),
    lastRunAt: integer('last_run_at'),
    createdAt: integer('created_at')
        .notNull(),
    // The provider, model and effort of this routine alone. A null provider uses the choice for routines.
    provider: text('provider'),
    model: text('model'),
    effort: text('effort'),
}, table => [
    index('routines_bot_id')
        .on(table.botId),
]);

// The task board. channelId stays empty until group channels exist.
const tasks = sqliteTable('tasks', {
    id: text('id')
        .primaryKey(),
    botId: text('bot_id')
        .notNull()
        .references(() => bots.id, { onDelete: 'cascade' }),
    channelId: text('channel_id'),
    title: text('title')
        .notNull(),
    status: text('status', { enum: TASK_STATUSES })
        .notNull(),
    blockedReason: text('blocked_reason'),
    createdAt: integer('created_at')
        .notNull(),
    updatedAt: integer('updated_at')
        .notNull(),
}, table => [
    index('tasks_bot_id')
        .on(table.botId),
]);

// The Meta WhatsApp phone number a bot receives from. The app secret, the verify token and the owner's
// number stay in the vault. A number belongs to one bot, and a bot has one number.
const whatsappConnections = sqliteTable('whatsapp_connections', {
    phoneNumberId: text('phone_number_id')
        .primaryKey(),
    botId: text('bot_id')
        .notNull()
        .references(() => bots.id, { onDelete: 'cascade' }),
    createdAt: integer('created_at')
        .notNull(),
}, table => [
    uniqueIndex('whatsapp_connections_bot_id')
        .on(table.botId),
]);

// The message ids Meta already delivered, so a retry is handled once. Old rows are removed after Meta's retry window.
const whatsappMessages = sqliteTable('whatsapp_messages', {
    messageId: text('message_id')
        .primaryKey(),
    botId: text('bot_id')
        .notNull()
        .references(() => bots.id, { onDelete: 'cascade' }),
    receivedAt: integer('received_at')
        .notNull(),
}, table => [
    index('whatsapp_messages_received_at')
        .on(table.receivedAt),
]);

// A URL that wakes a bot. Only the SHA-256 hash of the token is stored, so the URL is shown once, at creation.
const webhooks = sqliteTable('webhooks', {
    id: text('id')
        .primaryKey(),
    botId: text('bot_id')
        .notNull()
        .references(() => bots.id, { onDelete: 'cascade' }),
    name: text('name')
        .notNull(),
    tokenHash: text('token_hash')
        .notNull()
        .unique(),
    // What the owner wants done with the calls of each provider.
    rules: text('rules', { mode: 'json' })
        .$type<Record<string, string>>()
        .notNull()
        .default({}),
    // The secret each provider signs its calls with. Only the owner sets one. It is never listed or shown to the bot.
    signingSecrets: text('signing_secrets', { mode: 'json' })
        .$type<Record<string, string>>()
        .notNull()
        .default({}),
    createdAt: integer('created_at')
        .notNull(),
}, table => [
    index('webhooks_bot_id')
        .on(table.botId),
]);

// The calls that reached a webhook's queue. WebhookStore keeps the last ones for 30 days.
const webhookCalls = sqliteTable('webhook_calls', {
    id: text('id')
        .primaryKey(),
    webhookId: text('webhook_id')
        .notNull()
        .references(() => webhooks.id, { onDelete: 'cascade' }),
    time: integer('time')
        .notNull(),
    provider: text('provider')
        .notNull(),
    event: text('event'),
    address: text('address'),
    userAgent: text('user_agent'),
}, table => [
    index('webhook_calls_webhook_id_time')
        .on(table.webhookId, table.time),
    index('webhook_calls_time')
        .on(table.time),
]);

// A page the bot checks on a schedule. Only a hash of the visible text is kept, plus the last text for the diff.
// `lastText` is capped in size. `textHash` is null until the first check sets the baseline.
const watches = sqliteTable('watches', {
    id: text('id')
        .primaryKey(),
    botId: text('bot_id')
        .notNull()
        .references(() => bots.id, { onDelete: 'cascade' }),
    name: text('name')
        .notNull(),
    url: text('url')
        .notNull(),
    intervalMinutes: integer('interval_minutes')
        .notNull(),
    keyword: text('keyword'),
    textHash: text('text_hash'),
    lastText: text('last_text'),
    nextCheckAt: integer('next_check_at')
        .notNull(),
    lastCheckedAt: integer('last_checked_at'),
    createdAt: integer('created_at')
        .notNull(),
}, table => [
    index('watches_bot_id')
        .on(table.botId),
]);

// An app event the bot reacts to. The app is polled on a schedule, and the bot is woken only for new items.
// `seen` holds the ids already handled as JSON, capped in size. It is null until the first check sets the baseline.
const appTriggers = sqliteTable('app_triggers', {
    id: text('id')
        .primaryKey(),
    botId: text('bot_id')
        .notNull()
        .references(() => bots.id, { onDelete: 'cascade' }),
    name: text('name')
        .notNull(),
    source: text('source')
        .notNull(),
    target: text('target')
        .notNull(),
    // The owner's instruction for each event. It is the bot's own text, never event content.
    prompt: text('prompt')
        .notNull(),
    intervalMinutes: integer('interval_minutes')
        .notNull(),
    // A paused trigger is not checked. Resuming records a new baseline, so nothing from the pause is sent.
    isEnabled: integer('is_enabled', { mode: 'boolean' })
        .notNull()
        .default(true),
    seen: text('seen', { mode: 'json' })
        .$type<string[]>(),
    nextCheckAt: integer('next_check_at')
        .notNull(),
    lastCheckedAt: integer('last_checked_at'),
    createdAt: integer('created_at')
        .notNull(),
}, table => [
    index('app_triggers_bot_id')
        .on(table.botId),
]);

// The mailbox of a bot. The password is never stored here: it is a vault secret with the bot prefix.
// `uidValidity` and `lastUid` are the position in the INBOX, so each mail is handled once.
const emailAccounts = sqliteTable('email_accounts', {
    botId: text('bot_id')
        .primaryKey()
        .references(() => bots.id, { onDelete: 'cascade' }),
    address: text('address')
        .notNull(),
    imapHost: text('imap_host')
        .notNull(),
    imapPort: integer('imap_port')
        .notNull(),
    smtpHost: text('smtp_host')
        .notNull(),
    smtpPort: integer('smtp_port')
        .notNull(),
    smtpSecure: integer('smtp_secure', { mode: 'boolean' })
        .notNull(),
    username: text('username')
        .notNull(),
    // Null until the first poll records the position. UIDVALIDITY is a 32 bit number, kept as text.
    uidValidity: text('uid_validity'),
    lastUid: integer('last_uid'),
    createdAt: integer('created_at')
        .notNull(),
    updatedAt: integer('updated_at')
        .notNull(),
});

// A mail that was taken for delivery. `handledAt` lets a restart retry an incomplete delivery.
const emailDeliveries = sqliteTable('email_deliveries', {
    botId: text('bot_id')
        .notNull()
        .references(() => bots.id, { onDelete: 'cascade' }),
    uidValidity: text('uid_validity')
        .notNull(),
    uid: integer('uid')
        .notNull(),
    claimedAt: integer('claimed_at')
        .notNull(),
    handledAt: integer('handled_at'),
}, table => [
    primaryKey({ columns: [table.botId, table.uidValidity, table.uid] }),
]);

// The model the owner chose for each kind of work. A null column means the CLI default,
// or no helper agent for browsing and documents.
const botModels = sqliteTable('bot_models', {
    botId: text('bot_id')
        .primaryKey()
        .references(() => bots.id, { onDelete: 'cascade' }),
    chatModel: text('chat_model'),
    routinesModel: text('routines_model'),
    reviewModel: text('review_model'),
    browsingModel: text('browsing_model'),
    documentsModel: text('documents_model'),
    searchModel: text('search_model'),
    checkinsModel: text('checkins_model'),
    webhooksModel: text('webhooks_model'),
    // The effort per kind of work, as a level of the CLI effort option. A null column is the CLI default.
    chatEffort: text('chat_effort'),
    routinesEffort: text('routines_effort'),
    reviewEffort: text('review_effort'),
    browsingEffort: text('browsing_effort'),
    documentsEffort: text('documents_effort'),
    searchEffort: text('search_effort'),
    checkinsEffort: text('checkins_effort'),
    webhooksEffort: text('webhooks_effort'),
});

// One model and effort choice for each provider a bot uses. Null leaves the provider default.
const botProviderModels = sqliteTable('bot_provider_models', {
    botId: text('bot_id')
        .notNull()
        .references(() => bots.id, { onDelete: 'cascade' }),
    provider: text('provider')
        .notNull(),
    model: text('model'),
    effort: text('effort'),
    defaultModel: text('default_model'),
    defaultEffort: text('default_effort'),
}, table => [
    primaryKey({ columns: [table.botId, table.provider] }),
]);

// The time, spending and step limits per turn, for chat turns and for routine, webhook and watch turns.
// A null column means no limit of that kind.
const botLimits = sqliteTable('bot_limits', {
    botId: text('bot_id')
        .primaryKey()
        .references(() => bots.id, { onDelete: 'cascade' }),
    chatMinutes: integer('chat_minutes'),
    chatUsd: real('chat_usd'),
    chatSteps: integer('chat_steps'),
    routineMinutes: integer('routine_minutes'),
    routineUsd: real('routine_usd'),
    routineSteps: integer('routine_steps'),
});

// Hosts the owner allowed the browser to reach although they are private. The browser is shared, so the list is too.
// A port of 0 allows every port of the host.
const browserAllowedHosts = sqliteTable('browser_allowed_hosts', {
    id: text('id')
        .primaryKey(),
    host: text('host')
        .notNull(),
    port: integer('port')
        .notNull(),
    createdAt: integer('created_at')
        .notNull(),
}, table => [
    uniqueIndex('browser_allowed_hosts_host_port')
        .on(table.host, table.port),
]);

// Remote MCP servers the owner connected by URL. A token is never stored here: it is a vault secret of the bot
// that asked for it, named by secretName, and secretBotId is that bot.
// catalogName and accountLabel let several accounts of the same catalog app (such as two Google accounts) live side by side.
const connectedApps = sqliteTable('connected_apps', {
    id: text('id')
        .primaryKey(),
    name: text('name')
        .notNull(),
    url: text('url')
        .notNull(),
    status: text('status', { enum: CONNECTED_APP_STATUSES })
        .notNull(),
    toolCount: integer('tool_count')
        .notNull(),
    problem: text('problem'),
    secretName: text('secret_name'),
    secretBotId: text('secret_bot_id'),
    catalogName: text('catalog_name'),
    accountLabel: text('account_label'),
    createdAt: integer('created_at')
        .notNull(),
}, table => [
    uniqueIndex('connected_apps_name')
        .on(table.name),
]);

// Named AI provider accounts. The primary account of a provider uses the provider id itself (such as "claude"),
// while additional accounts use "<provider>--<slug>" with isolated credentials and separate plan usage.
const providerAccounts = sqliteTable('provider_accounts', {
    id: text('id')
        .primaryKey(),
    provider: text('provider')
        .notNull(),
    label: text('label')
        .notNull(),
    method: text('method'),
    createdAt: integer('created_at')
        .notNull(),
}, table => [
    index('provider_accounts_provider')
        .on(table.provider),
]);

// The scripts the owner's bot registers as integrations. The key is never a column: it stays in the vault.
const integrations = sqliteTable('integrations', {
    id: text('id')
        .primaryKey(),
    botId: text('bot_id')
        .notNull()
        .references(() => bots.id, { onDelete: 'cascade' }),
    name: text('name')
        .notNull(),
    entryPath: text('entry_path')
        .notNull(),
    command: text('command', { enum: INTEGRATION_COMMANDS })
        .notNull(),
    secretName: text('secret_name'),
    entryHash: text('entry_hash')
        .notNull(),
    createdAt: integer('created_at')
        .notNull(),
    updatedAt: integer('updated_at')
        .notNull(),
}, table => [
    uniqueIndex('integrations_bot_name')
        .on(table.botId, table.name),
]);

// The last runs of an integration. The output is redacted before it is stored.
const integrationRuns = sqliteTable('integration_runs', {
    id: text('id')
        .primaryKey(),
    integrationId: text('integration_id')
        .notNull()
        .references(() => integrations.id, { onDelete: 'cascade' }),
    startedAt: integer('started_at')
        .notNull(),
    exitCode: integer('exit_code'),
    timedOut: integer('timed_out', { mode: 'boolean' })
        .notNull(),
    output: text('output')
        .notNull(),
});

// A group chat or project channel. Its messages live in channelMessages, not in the bots' own chats.
// Channel names are unique without case, so "Project" and "project" cannot both exist.
const channels = sqliteTable('channels', {
    id: text('id')
        .primaryKey(),
    name: text('name')
        .notNull(),
    // Members of an isolated channel message only each other, and other bots cannot message them.
    isIsolated: integer('is_isolated', { mode: 'boolean' })
        .notNull()
        .default(false),
    createdAt: integer('created_at')
        .notNull(),
}, table => [
    uniqueIndex('channels_name_lower')
        .on(sql`lower(${table.name})`),
]);

// The bots in a channel. Exactly one member is the manager, the bot that splits the owner's requests.
const channelMembers = sqliteTable('channel_members', {
    channelId: text('channel_id')
        .notNull()
        .references(() => channels.id, { onDelete: 'cascade' }),
    botId: text('bot_id')
        .notNull()
        .references(() => bots.id, { onDelete: 'cascade' }),
    isManager: integer('is_manager', { mode: 'boolean' })
        .notNull()
        .default(false),
    joinedAt: integer('joined_at')
        .notNull(),
}, table => [
    primaryKey({ columns: [table.channelId, table.botId] }),
    index('channel_members_bot_id')
        .on(table.botId),
]);

// Channel messages. The author is a bot id that is set to null when the bot is deleted, so the history stays.
// The name and mascot are copied into the row, so a message from a deleted bot still shows who wrote it.
const channelMessages = sqliteTable('channel_messages', {
    sequence: integer('sequence')
        .primaryKey({ autoIncrement: true }),
    id: text('id')
        .notNull()
        .unique(),
    channelId: text('channel_id')
        .notNull()
        .references(() => channels.id, { onDelete: 'cascade' }),
    authorBotId: text('author_bot_id')
        .references(() => bots.id, { onDelete: 'set null' }),
    authorName: text('author_name')
        .notNull(),
    authorColor: text('author_color', { enum: MASCOT_COLOR_NAMES })
        .notNull(),
    authorShape: text('author_shape', { enum: MASCOT_SHAPES })
        .notNull(),
    authorEyes: text('author_eyes', { enum: MASCOT_EYES })
        .notNull()
        .default('smile'),
    role: text('role', { enum: MESSAGE_ROLES })
        .notNull(),
    kind: text('kind')
        .notNull(),
    content: text('content', { mode: 'json' })
        .$type<MessageBody>()
        .notNull(),
    createdAt: integer('created_at')
        .notNull(),
}, table => [
    index('channel_messages_channel_id')
        .on(table.channelId),
]);

// One row for each browser that turned notifications on. The endpoint is the push service address of that browser.
const pushSubscriptions = sqliteTable('push_subscriptions', {
    id: text('id')
        .primaryKey(),
    endpoint: text('endpoint')
        .notNull(),
    p256dh: text('p256dh')
        .notNull(),
    auth: text('auth')
        .notNull(),
    createdAt: integer('created_at')
        .notNull(),
}, table => [
    uniqueIndex('push_subscriptions_endpoint')
        .on(table.endpoint),
]);

export { appTriggers, botLimits, botModels, botProviderModels, botRules, botSkills, bots, browserAllowedHosts, channelMembers, channelMessages, channels, connectedApps, emailAccounts, emailDeliveries, integrationRuns, integrations, messages, passkeys, providerAccounts, pushSubscriptions, routines, settings, tasks, turnQueue, turnWaits, watches, webhookCalls, webhooks, whatsappConnections, whatsappMessages };
export type { StoredUploadRecord };
