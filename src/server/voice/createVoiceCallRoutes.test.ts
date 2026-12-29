import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ActingPerson } from '../access/hubSession.ts';
import { openDatabase } from '../store/openDatabase.ts';
import type { OpenedDatabase } from '../store/openDatabase.ts';
import { SettingsStore } from '../store/SettingsStore.ts';
import { Vault } from '../vault/Vault.ts';
import { createVoiceCallRoutes } from './createVoiceCallRoutes.ts';
import { VoiceCallConfig } from './VoiceCallConfig.ts';

describe('createVoiceCallRoutes', () => {
    let tempDir: string;
    let vault: Vault;
    let opened: OpenedDatabase;
    let config: VoiceCallConfig;

    beforeEach(async () => {
        tempDir = mkdtempSync(join(tmpdir(), 'cloudbot-voice-routes-'));
        vault = new Vault(tempDir);
        opened = await openDatabase(':memory:');
        config = new VoiceCallConfig({
            vault,
            settings: new SettingsStore(opened.db),
            checkApiKey: vi.fn((key: string) => Promise.resolve(key === 'valid-fake-key' ? 200 : 401)),
        });
    });

    afterEach(() => {
        opened.close();
        rmSync(tempDir, { recursive: true, force: true });
    });

    it('reads config, saves and removes the key, and updates settings without returning the secret', async () => {
        const app = createVoiceCallRoutes({ config });

        const initial = await app.request('/api/voice/live/config');

        expect(initial.status)
            .toBe(200);
        expect(await initial.json())
            .toMatchObject({ hasApiKey: false, keySource: 'none', canManageKey: true });

        const saved = await app.request('/api/voice/live/key', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ apiKey: 'valid-fake-key' }),
        });
        const savedText = await saved.text();

        expect(saved.status)
            .toBe(200);
        expect(savedText)
            .not.toContain('valid-fake-key');
        expect(JSON.parse(savedText))
            .toMatchObject({ hasApiKey: true, keySource: 'voice' });

        const settingsResponse = await app.request('/api/voice/live/settings', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ voice: 'Leda', speed: 1.25, language: 'pt-BR' }),
        });

        expect(settingsResponse.status)
            .toBe(200);
        expect(await settingsResponse.json())
            .toEqual({ settings: { voice: 'Leda', speed: 1.25, language: 'pt-BR' } });

        const removed = await app.request('/api/voice/live/key', { method: 'DELETE' });

        expect(removed.status)
            .toBe(200);
        expect(await removed.json())
            .toMatchObject({ hasApiKey: false, keySource: 'none' });
    });

    it('refuses key changes from non-owner members in shared groups', async () => {
        let acting: ActingPerson | undefined = { name: 'Ana', role: 'member' };
        const app = createVoiceCallRoutes({
            config,
            isGroup: true,
            readActing: () => acting,
        });

        const memberConfig = await app.request('/api/voice/live/config');

        expect(await memberConfig.json())
            .toMatchObject({ canManageKey: false });

        const memberSave = await app.request('/api/voice/live/key', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ apiKey: 'valid-fake-key' }),
        });

        expect(memberSave.status)
            .toBe(403);

        const memberDelete = await app.request('/api/voice/live/key', { method: 'DELETE' });

        expect(memberDelete.status)
            .toBe(403);

        acting = { name: 'Mateus', role: 'owner' };

        const ownerSave = await app.request('/api/voice/live/key', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ apiKey: 'valid-fake-key' }),
        });

        expect(ownerSave.status)
            .toBe(200);
    });

    it('rejects bad key payloads and invalid settings with 400', async () => {
        const app = createVoiceCallRoutes({ config });

        const emptyKey = await app.request('/api/voice/live/key', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ apiKey: '   ' }),
        });

        expect(emptyKey.status)
            .toBe(400);

        const rejectedKey = await app.request('/api/voice/live/key', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ apiKey: 'wrong-key' }),
        });

        expect(rejectedKey.status)
            .toBe(400);

        const badSettings = await app.request('/api/voice/live/settings', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ voice: 'NotAVoice' }),
        });

        expect(badSettings.status)
            .toBe(400);
    });
});
