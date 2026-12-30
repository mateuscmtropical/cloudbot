const VOICE_CALL_MODEL = 'gemini-live-1';

const VOICE_CALL_VOICES = [
    { id: 'Kore', label: 'Kore', tone: 'Firm' },
    { id: 'Aoede', label: 'Aoede', tone: 'Breezy' },
    { id: 'Leda', label: 'Leda', tone: 'Youthful' },
    { id: 'Puck', label: 'Puck', tone: 'Upbeat' },
    { id: 'Charon', label: 'Charon', tone: 'Informative' },
    { id: 'Fenrir', label: 'Fenrir', tone: 'Excitable' },
    { id: 'Orus', label: 'Orus', tone: 'Deep' },
    { id: 'Zephyr', label: 'Zephyr', tone: 'Bright' },
] as const;

type VoiceCallVoiceId = (typeof VOICE_CALL_VOICES)[number]['id'];

const VOICE_CALL_SPEEDS = [0.75, 1, 1.25, 1.5, 2] as const;

type VoiceCallSpeed = (typeof VOICE_CALL_SPEEDS)[number];

const VOICE_CALL_LANGUAGES = [
    { code: 'auto', label: 'Automatic' },
    { code: 'pt-BR', label: 'Portuguese (Brazil)' },
    { code: 'en-US', label: 'English' },
    { code: 'es-ES', label: 'Spanish' },
    { code: 'fr-FR', label: 'French' },
    { code: 'de-DE', label: 'German' },
    { code: 'it-IT', label: 'Italian' },
    { code: 'ja-JP', label: 'Japanese' },
] as const;

type VoiceCallLanguageCode = (typeof VOICE_CALL_LANGUAGES)[number]['code'];

interface VoiceCallSettings {
    voice: VoiceCallVoiceId;
    speed: VoiceCallSpeed;
    language: VoiceCallLanguageCode;
}

const DEFAULT_VOICE_CALL_SETTINGS: VoiceCallSettings = {
    voice: 'Kore',
    speed: 1,
    language: 'auto',
};

type VoiceCallKeySource = 'voice' | 'gemini' | 'none';

interface VoiceCallConfigResponse {
    hasApiKey: boolean;
    keySource: VoiceCallKeySource;
    canManageKey: boolean;
    model: string;
    settings: VoiceCallSettings;
}

type VoiceCallClientMessage =
    | {
        type: 'start';
        botId: string;
        voice?: VoiceCallVoiceId;
        language?: VoiceCallLanguageCode;
    }
    | {
        type: 'updateConfig';
        voice?: VoiceCallVoiceId;
        language?: VoiceCallLanguageCode;
    }
    | {
        type: 'end';
    };

type VoiceCallReconnectReason = 'voiceChange' | 'languageChange' | 'sessionRefresh';
type VoiceCallBotActivityState = 'idle' | 'working' | 'approvalRequired';
type VoiceCallErrorCode = 'missingKey' | 'invalidKey' | 'rateLimit' | 'upstreamError' | 'botNotFound' | 'badRequest';

type VoiceCallServerMessage =
    | {
        type: 'ready';
        voice: VoiceCallVoiceId;
        language: VoiceCallLanguageCode;
        botName: string;
    }
    | {
        type: 'reconnecting';
        reason: VoiceCallReconnectReason;
        voice: VoiceCallVoiceId;
        language: VoiceCallLanguageCode;
    }
    | {
        type: 'interrupted';
    }
    | {
        type: 'turnComplete';
    }
    | {
        type: 'transcript';
        speaker: 'user' | 'assistant';
        text: string;
        isFinal: boolean;
    }
    | {
        type: 'botActivity';
        state: VoiceCallBotActivityState;
        summary?: string;
    }
    | {
        type: 'error';
        code: VoiceCallErrorCode;
        message: string;
        recoverable: boolean;
    }
    | {
        type: 'closed';
        reason?: string;
    };

const VOICE_ID_LIST: string[] = VOICE_CALL_VOICES.map(entry => entry.id);
const LANGUAGE_CODE_LIST: string[] = VOICE_CALL_LANGUAGES.map(entry => entry.code);
const VOICE_IDS = new Set<string>(VOICE_ID_LIST);
const SPEED_VALUES = new Set<number>(VOICE_CALL_SPEEDS);
const LANGUAGE_CODES = new Set<string>(LANGUAGE_CODE_LIST);

function isVoiceCallVoiceId(value: unknown): value is VoiceCallVoiceId {
    return typeof value === 'string' && VOICE_IDS.has(value);
}

function isVoiceCallSpeed(value: unknown): value is VoiceCallSpeed {
    return typeof value === 'number' && SPEED_VALUES.has(value);
}

function isVoiceCallLanguageCode(value: unknown): value is VoiceCallLanguageCode {
    return typeof value === 'string' && LANGUAGE_CODES.has(value);
}

function normalizeVoiceCallSettings(raw: unknown): VoiceCallSettings {
    if (typeof raw !== 'object' || raw === null) {
        return { ...DEFAULT_VOICE_CALL_SETTINGS };
    }

    const voiceValue: unknown = Reflect.get(raw, 'voice');
    const speedValue: unknown = Reflect.get(raw, 'speed');
    const languageValue: unknown = Reflect.get(raw, 'language');

    return {
        voice: isVoiceCallVoiceId(voiceValue) ? voiceValue : DEFAULT_VOICE_CALL_SETTINGS.voice,
        speed: isVoiceCallSpeed(speedValue) ? speedValue : DEFAULT_VOICE_CALL_SETTINGS.speed,
        language: isVoiceCallLanguageCode(languageValue) ? languageValue : DEFAULT_VOICE_CALL_SETTINGS.language,
    };
}

function findVoiceCallLanguageLabel(code: VoiceCallLanguageCode): string {
    const match = VOICE_CALL_LANGUAGES.find(entry => entry.code === code);

    return match?.label ?? 'Automatic';
}

export {
    DEFAULT_VOICE_CALL_SETTINGS,
    VOICE_CALL_LANGUAGES,
    VOICE_CALL_MODEL,
    VOICE_CALL_SPEEDS,
    VOICE_CALL_VOICES,
    findVoiceCallLanguageLabel,
    isVoiceCallLanguageCode,
    isVoiceCallSpeed,
    isVoiceCallVoiceId,
    normalizeVoiceCallSettings,
};
export type {
    VoiceCallBotActivityState,
    VoiceCallClientMessage,
    VoiceCallConfigResponse,
    VoiceCallErrorCode,
    VoiceCallKeySource,
    VoiceCallLanguageCode,
    VoiceCallReconnectReason,
    VoiceCallServerMessage,
    VoiceCallSettings,
    VoiceCallSpeed,
    VoiceCallVoiceId,
};
