import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openDatabase } from '../store/openDatabase.ts';
import type { OpenedDatabase } from '../store/openDatabase.ts';
import { SettingsStore } from '../store/SettingsStore.ts';
import { Vault } from '../vault/Vault.ts';
import {
    GEMINI_PROVIDER_API_KEY_NAME,
    GEMINI_VOICE_API_KEY_NAME,
    VoiceCallConfig,
    VoiceCallKeyError,
} from './VoiceCallConfig.ts';

describe('VoiceCallConfig', () => {
    let tempDir: string;
    let vault: Vault;
    let opened: OpenedDatabase;
    let settings: SettingsStore;

    beforeEach(async () => {
        tempDir = mkdtempSync(join(tmpdir(), 'cloudbot-voice-config-'));
        vault = new Vault(tempDir);
        opened = await openDatabase(':memory:');
        settings = new SettingsStore(opened.db);
    });

    afterEach(() => {
        opened.close();
        rmSync(tempDir, { recursive: true, force: true });
    });

    it('reports no key and default settings on a fresh vault', async () => {
        const config = new VoiceCallConfig({ vault, settings, checkApiKey: vi.fn() });
        const status = await config.getStatus(true);

        expect(status)
            .toEqual({
                hasApiKey: false,
                keySource: 'none',
                canManageKey: true,
                model: 'gemini-live-1',
                settings: {
                    voice: 'Kore',
                    speed: 1,
                    language: 'auto',
                },
            });
        expect(config.readApiKey())
            .toBeUndefined();
    });

    it('reuses GEMINI_API_KEY from the vault when no dedicated voice key is stored', async () => {
        vault.set(GEMINI_PROVIDER_API_KEY_NAME, 'fake-provider-gemini-key');
        const config = new VoiceCallConfig({ vault, settings, checkApiKey: vi.fn() });
        const status = await config.getStatus(true);

        expect(status.hasApiKey)
            .toBe(true);
        expect(status.keySource)
            .toBe('gemini');
        expect(config.readApiKey())
            .toBe('fake-provider-gemini-key');
        expect(JSON.stringify(status))
            .not.toContain('fake-provider-gemini-key');
    });

    it('validates and stores a dedicated voice key in the vault without exposing it', async () => {
        const checkApiKey = vi.fn(() => Promise.resolve(200));
        const config = new VoiceCallConfig({ vault, settings, checkApiKey });

        vault.set(GEMINI_PROVIDER_API_KEY_NAME, 'fake-provider-key');

        const status = await config.saveApiKey('  fake-voice-key-123  ', true);

        expect(checkApiKey)
            .toHaveBeenCalledWith('fake-voice-key-123');
        expect(status.hasApiKey)
            .toBe(true);
        expect(status.keySource)
            .toBe('voice');
        expect(vault.get(GEMINI_VOICE_API_KEY_NAME))
            .toBe('fake-voice-key-123');
        expect(config.readApiKey())
            .toBe('fake-voice-key-123');
        expect(JSON.stringify(status))
            .not.toContain('fake-voice-key-123');

        const afterRemove = await config.removeApiKey(true);

        expect(afterRemove.keySource)
            .toBe('gemini');
        expect(vault.has(GEMINI_VOICE_API_KEY_NAME))
            .toBe(false);
    });

    it('rejects invalid or rejected keys without modifying the vault', async () => {
        const checkApiKey = vi.fn(() => Promise.resolve(401));
        const config = new VoiceCallConfig({ vault, settings, checkApiKey });

        await expect(config.saveApiKey('bad key with spaces', true))
            .rejects.toThrow(VoiceCallKeyError);
        expect(checkApiKey)
            .not.toHaveBeenCalled();

        await expect(config.saveApiKey('fake-rejected-key', true))
            .rejects.toThrow('Google rejected this API key');
        expect(vault.has(GEMINI_VOICE_API_KEY_NAME))
            .toBe(false);
    });

    it('reports a 502 error when Google cannot be reached during key verification', async () => {
        const checkApiKey = vi.fn(() => Promise.reject(new Error('network down')));
        const config = new VoiceCallConfig({ vault, settings, checkApiKey });

        await expect(config.saveApiKey('fake-key-offline', true))
            .rejects.toMatchObject({ statusCode: 502 });
    });

    it('persists valid voice, speed and language preferences and rejects invalid values', async () => {
        const config = new VoiceCallConfig({ vault, settings, checkApiKey: vi.fn() });
        const updated = await config.updateSettings({ voice: 'Aoede', speed: 1.5, language: 'pt-BR' });

        expect(updated)
            .toEqual({ voice: 'Aoede', speed: 1.5, language: 'pt-BR' });

        const reloaded = await config.readSettings();

        expect(reloaded)
            .toEqual({ voice: 'Aoede', speed: 1.5, language: 'pt-BR' });

        expect(await config.updateSettings({ voice: 'UnknownVoice' }))
            .toBeUndefined();
        expect(await config.updateSettings({ speed: 99 }))
            .toBeUndefined();
        expect(await config.updateSettings({ language: 'xx-XX' }))
            .toBeUndefined();
        expect(await config.updateSettings({}))
            .toBeUndefined();
    });
});
