import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { AcpEngine } from '../agent/AcpEngine.ts';
import type { AgentEvent } from '../agent/AgentEvent.ts';
import type { AgentRunner, TurnRequest } from '../agent/AgentRunner.ts';
import type { ProviderMethod } from '../setup/SetupConversation.ts';
import { Vault } from '../vault/Vault.ts';
import { ACP_PROVIDERS, LOCAL_ACP_ARGS, PLACEHOLDER_KEY, createAcpProviders, methodRunner, offerAgyModels } from './acpProviders.ts';
import { CliModelList } from './CliModelList.ts';
import { ProviderModelCatalogs } from './ProviderModelCatalogs.ts';

describe('Copilot logout', () => {
    it('uses ACP, refreshes a cached sign-in and accepts an unknown result after successful logout', async () => {
        using logout = vi.spyOn(AcpEngine.prototype, 'signOut')
            .mockResolvedValue(undefined);
        using status = vi.spyOn(AcpEngine.prototype, 'isSignedIn')
            .mockResolvedValueOnce(true)
            .mockResolvedValueOnce(undefined);
        const dataDir = await mkdtemp(join(tmpdir(), 'cloudbot-acp-logout-'));

        try {
            const providers = await createAcpProviders({
                agentUser: undefined,
                vault: new Vault(dataDir),
                loopback: { grantTurn: vi.fn(), close: () => Promise.resolve() },
                methodFor: () => Promise.resolve('signIn'),
                dataDir,
                localPaths: { copilot: '/fake/copilot' },
            });
            const [copilot] = providers.signIns;

            expect(copilot?.id)
                .toBe('copilot');
            expect(await copilot?.isSignedIn())
                .toBe(true);
            await copilot?.signOut?.();
            expect(logout)
                .toHaveBeenCalledOnce();
            expect(status)
                .toHaveBeenCalledTimes(2);
        } finally {
            await rm(dataDir, { recursive: true, force: true });
        }
    });
});

describe('Grok ACP provider', () => {
    it('starts ACP with updates disabled and Ask permission mode forced', () => {
        expect(LOCAL_ACP_ARGS.grok)
            .toEqual(['--permission-mode', 'default', '--no-auto-update', 'agent', 'stdio']);
    });

    it('authenticates a subscription with the cached token in headless mode', () => {
        const grok = ACP_PROVIDERS.find(provider => provider.id === 'grok');

        expect(grok?.signIn)
            .toMatchObject({ site: 'xAI', authMethodId: 'cached_token', headlessAuth: true });
    });

    it('routes API key mode through Grok ACP and the local xAI proxy', () => {
        const grok = ACP_PROVIDERS.find(provider => provider.id === 'grok');
        const apiKey = grok?.apiKey;

        expect(apiKey)
            .toMatchObject({
                secretName: 'XAI_API_KEY',
                upstreamUrl: 'https://api.x.ai',
                keyHeader: { name: 'authorization', prefix: 'Bearer ' },
                checkUrl: 'https://api.x.ai/v1/models',
                authMethodId: 'xai.api_key',
                headlessAuth: true,
            });
        expect(apiKey?.environment('http://127.0.0.1:3456'))
            .toEqual({ XAI_API_KEY: PLACEHOLDER_KEY, GROK_XAI_API_BASE_URL: 'http://127.0.0.1:3456/v1' });
    });
});

describe('Gemini subscription models', () => {
    const listed = { models: [{ id: 'gemini-4-neon', label: 'Gemini Neon', efforts: ['low', 'high'] }], defaultModel: null, defaultEffort: null };
    const reported = { models: [{ id: 'pro', label: 'Pro', efforts: [] }], defaultModel: 'pro', defaultEffort: null };

    it('offers the models agy lists, in place of an older list', async () => {
        const catalogs = new ProviderModelCatalogs();
        const older = { ...listed, models: [{ id: 'gemini-old', label: 'Old', efforts: [] }] };

        catalogs.set('gemini', older);
        await offerAgyModels(catalogs, 'gemini', 'signIn', true, new CliModelList(() => Promise.resolve(listed)));

        expect(catalogs.get('gemini'))
            .toEqual(listed);
    });

    it('leaves the list of a Gemini key alone', async () => {
        const catalogs = new ProviderModelCatalogs();

        catalogs.set('gemini', reported);
        await offerAgyModels(catalogs, 'gemini', 'apiKey', true, new CliModelList(() => Promise.resolve(listed)));
        await offerAgyModels(catalogs, 'gemini', 'apiKey', false, undefined);

        expect(catalogs.get('gemini'))
            .toEqual(reported);
    });

    it('keeps the last list in the picker when agy cannot list its models, and drops it when agy is signed out', async () => {
        const catalogs = new ProviderModelCatalogs();
        const failing = new CliModelList(() => Promise.reject(new Error('offline')));

        catalogs.set('gemini', listed);
        await offerAgyModels(catalogs, 'gemini', 'signIn', true, failing);

        expect(catalogs.get('gemini'))
            .toEqual(listed);

        await offerAgyModels(catalogs, 'gemini', 'signIn', false, failing);

        expect(catalogs.get('gemini'))
            .toBeUndefined();
    });

    it('drops a list that was read before the connection method changed', async () => {
        const catalogs = new ProviderModelCatalogs();
        const models = new CliModelList(() => {
            catalogs.clear('gemini');

            return Promise.resolve(listed);
        });

        await offerAgyModels(catalogs, 'gemini', 'signIn', true, models);

        expect(catalogs.get('gemini'))
            .toBeUndefined();
    });
});

describe('methodRunner', () => {
    it('compacts on the runner of the way the owner connected last, and does nothing without one', async () => {
        const compacted: string[] = [];
        const recordingRunner = (name: string): AgentRunner => ({
            async* runTurn(): AsyncGenerator<AgentEvent> {
                await Promise.resolve();
                yield { type: 'text', text: name };
            },
            compactSession(): Promise<void> {
                compacted.push(name);

                return Promise.resolve();
            },
        });
        let method: ProviderMethod | undefined = 'apiKey';
        const runner = methodRunner(recordingRunner('sign-in'), recordingRunner('key'), () => Promise.resolve(method));

        await runner.compactSession?.(makeRequest());
        method = 'signIn';
        await runner.compactSession?.(makeRequest());
        const idle = methodRunner(undefined, undefined, () => Promise.resolve('signIn'));

        await idle.compactSession?.(makeRequest());

        expect(compacted)
            .toEqual(['key', 'sign-in']);
    });
});

function makeRequest(): TurnRequest {
    return { botId: 'bot-1', workspaceDir: '/tmp', prompt: 'Hello', abortSignal: new AbortController().signal };
}
