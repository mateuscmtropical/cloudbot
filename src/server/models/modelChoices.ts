import { CHECKIN_DEFAULT_MODEL } from '../routines/checkin.ts';

// The aliases the claude CLI takes in its --model option.
const MODEL_ALIASES: readonly string[] = ['fable', 'opus', 'sonnet', 'haiku'];
// Full model ids start with "claude-", or with "gemini-" for a Gemini subscription on agy, such as
// gemini-4-hydrogen-low. The pattern keeps any other text away from the CLI.
const MODEL_ID_PATTERN = /^(claude|gemini)-[a-z0-9.-]+$/;
const MAX_MODEL_LENGTH = 100;
// chat, routines, checkins, webhooks and review pick the model of a turn. search, browsing and documents are
// helper agents, and a null choice for one of them means the bot has no helper for that work.
const MODEL_KINDS = ['chat', 'routines', 'checkins', 'webhooks', 'review', 'search', 'browsing', 'documents'] as const;
// The levels of the claude CLI --effort option.
const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
// The kind and the field name the web app and the tool use for its effort. The order is the panel's order.
const EFFORT_FIELDS = [
    ['chat', 'chatEffort'],
    ['routines', 'routinesEffort'],
    ['checkins', 'checkinsEffort'],
    ['webhooks', 'webhooksEffort'],
    ['review', 'reviewEffort'],
    ['search', 'searchEffort'],
    ['browsing', 'browsingEffort'],
    ['documents', 'documentsEffort'],
] as const;

type ModelKind = (typeof MODEL_KINDS)[number];
type EffortLevel = (typeof EFFORT_LEVELS)[number];

// A null choice means the CLI default model, or no helper for search, browsing and documents.
interface ModelChoices {
    chat: string | null;
    routines: string | null;
    checkins: string | null;
    webhooks: string | null;
    review: string | null;
    search: string | null;
    browsing: string | null;
    documents: string | null;
}

// A null effort means the CLI default effort. The effort of a helper is null when it has no helper.
interface EffortChoices {
    chat: EffortLevel | null;
    routines: EffortLevel | null;
    checkins: EffortLevel | null;
    webhooks: EffortLevel | null;
    review: EffortLevel | null;
    search: EffortLevel | null;
    browsing: EffortLevel | null;
    documents: EffortLevel | null;
}

// The effort fields as the web app and the bot's tool name them.
interface EffortFields {
    chatEffort: EffortLevel | null;
    routinesEffort: EffortLevel | null;
    checkinsEffort: EffortLevel | null;
    webhooksEffort: EffortLevel | null;
    reviewEffort: EffortLevel | null;
    searchEffort: EffortLevel | null;
    browsingEffort: EffortLevel | null;
    documentsEffort: EffortLevel | null;
}

interface ModelInputError {
    error: string;
}

const INVALID_BODY: ModelInputError = { error: 'Send an object with a model for each kind of work.' };
const INVALID_EFFORT_BODY: ModelInputError = { error: 'Send an object with an effort for each kind of work.' };

function isValidModel(value: string): boolean {
    if (value.length > MAX_MODEL_LENGTH) {
        return false;
    }

    return MODEL_ALIASES.includes(value) || MODEL_ID_PATTERN.test(value);
}

// The claude CLI gets only its own models. A Gemini choice leaves it on its default.
function isClaudeModel(value: string): boolean {
    return MODEL_ALIASES.includes(value) || value.startsWith('claude-');
}

function isValidChoice(value: unknown): boolean {
    if (value === undefined || value === null) {
        return true;
    }

    return typeof value === 'string' && isValidModel(value);
}

function toChoice(value: unknown): string | null {
    return typeof value === 'string' ? value : null;
}

// A missing or null field means the CLI default, so a PUT with no fields clears every choice.
function parseModelInput(payload: unknown): ModelChoices | ModelInputError {
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
        return INVALID_BODY;
    }

    const fields = payload as Record<string, unknown>;
    const invalidKinds: ModelKind[] = MODEL_KINDS.filter(kind => !isValidChoice(fields[kind]));
    const firstInvalidKind = invalidKinds[0];

    if (firstInvalidKind !== undefined) {
        return { error: `The ${firstInvalidKind} model must be null, an alias such as haiku or sonnet, or a full model id that starts with claude- or gemini-.` };
    }

    return {
        chat: toChoice(fields.chat),
        routines: toChoice(fields.routines),
        checkins: toChoice(fields.checkins),
        webhooks: toChoice(fields.webhooks),
        review: toChoice(fields.review),
        search: toChoice(fields.search),
        browsing: toChoice(fields.browsing),
        documents: toChoice(fields.documents),
    };
}

function isEffortLevel(value: unknown): value is EffortLevel {
    return typeof value === 'string' && (EFFORT_LEVELS as readonly string[]).includes(value);
}

function isValidEffort(value: unknown): boolean {
    return value === undefined || value === null || isEffortLevel(value);
}

// Only a level from the list is kept. A value that is not one becomes the default.
function toEffortChoice(value: unknown): EffortLevel | null {
    return isEffortLevel(value) ? value : null;
}

// A missing or null effort field means the CLI default. The field names are the ones the web app and the tool use.
function parseEffortInput(payload: unknown): EffortChoices | ModelInputError {
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
        return INVALID_EFFORT_BODY;
    }

    const fields = payload as Record<string, unknown>;
    const invalidKinds = EFFORT_FIELDS.filter(([, field]) => !isValidEffort(fields[field]));
    const firstInvalid = invalidKinds[0];

    if (firstInvalid !== undefined) {
        return { error: `The ${firstInvalid[0]} effort must be null, or one of low, medium, high, xhigh or max.` };
    }

    return {
        chat: toEffortChoice(fields.chatEffort),
        routines: toEffortChoice(fields.routinesEffort),
        checkins: toEffortChoice(fields.checkinsEffort),
        webhooks: toEffortChoice(fields.webhooksEffort),
        review: toEffortChoice(fields.reviewEffort),
        search: toEffortChoice(fields.searchEffort),
        browsing: toEffortChoice(fields.browsingEffort),
        documents: toEffortChoice(fields.documentsEffort),
    };
}

function toEffortFields(efforts: EffortChoices): EffortFields {
    return {
        chatEffort: efforts.chat,
        routinesEffort: efforts.routines,
        checkinsEffort: efforts.checkins,
        webhooksEffort: efforts.webhooks,
        reviewEffort: efforts.review,
        searchEffort: efforts.search,
        browsingEffort: efforts.browsing,
        documentsEffort: efforts.documents,
    };
}

function isModelInputError(value: ModelChoices | ModelInputError): value is ModelInputError {
    return 'error' in value;
}

// Webhook turns use the webhooks choice, then the routines choice, then the chat choice. Routine and bot turns
// skip the webhooks step. Undefined keeps the CLI default. A check-in never falls back to the chat model. It uses
// the check-ins choice, then the routines choice, then the cheap default.
function chooseTurnModel(choices: ModelChoices, source: 'chat' | 'routine' | 'checkin' | 'webhook' | 'bot'): string | undefined {
    if (source === 'checkin') {
        return choices.checkins ?? choices.routines ?? CHECKIN_DEFAULT_MODEL;
    }

    const webhooksChoice = source === 'webhook' ? choices.webhooks : null;
    const routinesChoice = source === 'chat' ? null : choices.routines;

    return webhooksChoice ?? routinesChoice ?? choices.chat ?? undefined;
}

// The same rule as the model: routine and webhook turns use the routines effort and fall back to the chat effort.
// A check-in skips the chat effort, because the chat effort was picked for a different model.
function chooseTurnEffort(efforts: EffortChoices, source: 'chat' | 'routine' | 'checkin' | 'webhook' | 'bot'): EffortLevel | undefined {
    if (source === 'checkin') {
        return efforts.checkins ?? efforts.routines ?? undefined;
    }

    const webhooksEffort = source === 'webhook' ? efforts.webhooks : null;
    const routinesEffort = source === 'chat' ? null : efforts.routines;

    return webhooksEffort ?? routinesEffort ?? efforts.chat ?? undefined;
}

export { EFFORT_LEVELS, MODEL_ALIASES, MODEL_KINDS, MODEL_ID_PATTERN, chooseTurnEffort, chooseTurnModel, isClaudeModel, isEffortLevel, isModelInputError, isValidModel, parseEffortInput, parseModelInput, toEffortChoice, toEffortFields };
export type { EffortChoices, EffortFields, EffortLevel, ModelChoices, ModelInputError, ModelKind };
