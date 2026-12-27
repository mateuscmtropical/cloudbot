import {
    DEFAULT_VOICE_CALL_SETTINGS,
    VOICE_CALL_MODEL,
    isVoiceCallLanguageCode,
    isVoiceCallSpeed,
    isVoiceCallVoiceId,
    normalizeVoiceCallSettings,
} from '../../shared/voiceCallTypes.ts';
import type {
    VoiceCallConfigResponse,
    VoiceCallKeySource,
    VoiceCallSettings,
} from '../../shared/voiceCallTypes.ts';
import type { SettingsStore } from '../store/SettingsStore.ts';
import type { Vault } from '../vault/Vault.ts';

// Dedicated vault key for live voice calls. When unset, CloudBot can reuse the Gemini provider API key.
const GEMINI_VOICE_API_KEY_NAME = 'GEMINI_VOICE_API_KEY';
const GEMINI_PROVIDER_API_KEY_NAME = 'GEMINI_API_KEY';
const VOICE_CALL_SETTINGS_KEY = 'voice.live.settings';
const GEMINI_MODELS_CHECK_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const MAX_API_KEY_LENGTH = 512;

type CheckGeminiApiKey = (apiKey: string) => Promise<number>;

interface VoiceCallConfigOptions {
    vault: Pick<Vault, 'get' | 'has' | 'set' | 'delete'>;
    settings: Pick<SettingsStore, 'get' | 'set'>;
    checkApiKey?: CheckGeminiApiKey | undefined;
    model?: string | undefined;
}

class VoiceCallKeyError extends Error {
    readonly statusCode: 400 | 502;

    constructor(message: string, statusCode: 400 | 502 = 400) {
        super(message);
        this.name = 'VoiceCallKeyError';
        this.statusCode = statusCode;
    }
}

async function defaultCheckGeminiApiKey(apiKey: string): Promise<number> {
    const response = await fetch(GEMINI_MODELS_CHECK_URL, {
        headers: { 'x-goog-api-key': apiKey },
        redirect: 'manual',
    });

    // Google returns 400 API_KEY_INVALID for malformed or wrong API keys.
    return response.status === 400 ? 401 : response.status;
}

function parseStoredSettings(raw: string | undefined): VoiceCallSettings {
    if (raw === undefined || raw.trim() === '') {
        return { ...DEFAULT_VOICE_CALL_SETTINGS };
    }

    try {
        const parsed: unknown = JSON.parse(raw);

        return normalizeVoiceCallSettings(parsed);
    } catch {
        return { ...DEFAULT_VOICE_CALL_SETTINGS };
    }
}

class VoiceCallConfig {
    private readonly vault: Pick<Vault, 'get' | 'has' | 'set' | 'delete'>;
    private readonly settings: Pick<SettingsStore, 'get' | 'set'>;
    private readonly checkApiKey: CheckGeminiApiKey;
    readonly model: string;

    constructor(options: VoiceCallConfigOptions) {
        this.vault = options.vault;
        this.settings = options.settings;
        this.checkApiKey = options.checkApiKey ?? defaultCheckGeminiApiKey;
        this.model = options.model ?? VOICE_CALL_MODEL;
    }

    // Internal server-only reader. Never return this value in HTTP responses or logs.
    readApiKey(): string | undefined {
        const voiceKey = this.vault.get(GEMINI_VOICE_API_KEY_NAME);

        if (voiceKey !== undefined && voiceKey.trim() !== '') {
            return voiceKey.trim();
        }

        const providerKey = this.vault.get(GEMINI_PROVIDER_API_KEY_NAME);

        return providerKey !== undefined && providerKey.trim() !== '' ? providerKey.trim() : undefined;
    }

    readKeySource(): VoiceCallKeySource {
        if (this.vault.has(GEMINI_VOICE_API_KEY_NAME)) {
            return 'voice';
        }

        if (this.vault.has(GEMINI_PROVIDER_API_KEY_NAME)) {
            return 'gemini';
        }

        return 'none';
    }

    async readSettings(): Promise<VoiceCallSettings> {
        const raw = await this.settings.get(VOICE_CALL_SETTINGS_KEY);

        return parseStoredSettings(raw);
    }

    async getStatus(canManageKey: boolean): Promise<VoiceCallConfigResponse> {
        const keySource = this.readKeySource();
        const savedSettings = await this.readSettings();

        return {
            hasApiKey: keySource !== 'none',
            keySource,
            canManageKey,
            model: this.model,
            settings: savedSettings,
        };
    }

    async saveApiKey(rawKey: string, canManageKey: boolean): Promise<VoiceCallConfigResponse> {
        const trimmed = rawKey.trim();

        if (trimmed.length === 0 || trimmed.length > MAX_API_KEY_LENGTH || /\s/.test(trimmed)) {
            throw new VoiceCallKeyError('Enter a valid Google AI Studio API key.', 400);
        }

        let status: number;

        try {
            status = await this.checkApiKey(trimmed);
        } catch {
            throw new VoiceCallKeyError('Could not reach Google to verify this API key. Try again.', 502);
        }

        if (status === 401 || status === 403) {
            throw new VoiceCallKeyError('Google rejected this API key. Check it in Google AI Studio and try again.', 400);
        }

        if (status < 200 || status >= 300) {
            throw new VoiceCallKeyError('Could not verify this API key with Google right now. Try again.', 502);
        }

        this.vault.set(GEMINI_VOICE_API_KEY_NAME, trimmed);

        return this.getStatus(canManageKey);
    }

    async removeApiKey(canManageKey: boolean): Promise<VoiceCallConfigResponse> {
        this.vault.delete(GEMINI_VOICE_API_KEY_NAME);

        return this.getStatus(canManageKey);
    }

    async updateSettings(patch: Record<string, unknown>): Promise<VoiceCallSettings | undefined> {
        const hasVoice = Object.hasOwn(patch, 'voice');
        const hasSpeed = Object.hasOwn(patch, 'speed');
        const hasLanguage = Object.hasOwn(patch, 'language');

        if (!hasVoice && !hasSpeed && !hasLanguage) {
            return undefined;
        }

        const voiceValue = patch.voice;
        const speedValue = patch.speed;
        const languageValue = patch.language;

        if ((hasVoice && !isVoiceCallVoiceId(voiceValue))
            || (hasSpeed && !isVoiceCallSpeed(speedValue))
            || (hasLanguage && !isVoiceCallLanguageCode(languageValue))) {
            return undefined;
        }

        const current = await this.readSettings();
        const next: VoiceCallSettings = {
            voice: isVoiceCallVoiceId(voiceValue) ? voiceValue : current.voice,
            speed: isVoiceCallSpeed(speedValue) ? speedValue : current.speed,
            language: isVoiceCallLanguageCode(languageValue) ? languageValue : current.language,
        };
        const serialized = JSON.stringify(next);

        await this.settings.set(VOICE_CALL_SETTINGS_KEY, serialized);

        return next;
    }
}

export {
    GEMINI_PROVIDER_API_KEY_NAME,
    GEMINI_VOICE_API_KEY_NAME,
    VOICE_CALL_SETTINGS_KEY,
    VoiceCallConfig,
    VoiceCallKeyError,
    defaultCheckGeminiApiKey,
};
export type { CheckGeminiApiKey, VoiceCallConfigOptions };
