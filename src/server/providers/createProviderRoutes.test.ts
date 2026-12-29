import { describe, expect, it, vi } from 'vitest';

import type { PermissionMode } from '../../shared/permissionModes.ts';
import type { BotProviderSummary, ProviderChoiceSummary } from '../../shared/providerTypes.ts';
import type { EffortChoices, ModelChoices } from '../models/modelChoices.ts';
import { ProviderDisconnectError } from '../setup/SetupConversation.ts';
import { createProviderRoutes, modelFor } from './createProviderRoutes.ts';
import { ProviderModelCatalogs } from './ProviderModelCatalogs.ts';
import type { ProviderModelChoice } from '../store/ModelStore.ts';
import type { ProviderToolDependencies } from './createProviderTools.ts';
import type { ProviderId } from './providerIds.ts';

const NO_CHOICES: ModelChoices = { chat: null, routines: null, checkins: null, webhooks: null, search: null, browsing: null, documents: null };
const NO_EFFORTS: EffortChoices = { chat: null, routines: null, checkins: null, webhooks: null, search: null, browsing: null, documents: null };

interface TestApp {
    request: (path: string, init?: RequestInit) => Response | Promise<Response>;
    dependencies: ProviderToolDependencies;
}

function createTestApp(connected: ProviderId[], chat: string | null = null, provider: ProviderId = 'claude', modelCatalogs?: ProviderModelCatalogs): TestApp {
    const providerChoices = new Map<string, ProviderModelChoice>();
    let storedMode: PermissionMode = 'auto';
    const permissionModes = {
        get: () => Promise.resolve(storedMode),
        set: (_botId: string, mode: PermissionMode) => {
            storedMode = mode;

            return Promise.resolve();
        },
    };
    const dependencies: ProviderToolDependencies = {
        available: ['claude', 'chatgpt', 'gemini'],
        connected: () => Promise.resolve(connected),
        providerFor: () => Promise.resolve(provider),
        setProvider: vi.fn(() => Promise.resolve()),
        offerProviders: vi.fn(() => Promise.resolve()),
    };
    let storedChoices: ModelChoices = { ...NO_CHOICES, chat };
    let storedEfforts: EffortChoices = { ...NO_EFFORTS };
    const app = createProviderRoutes({
        providers: dependencies,
        modelStore: {
            get: () => Promise.resolve(storedChoices),
            set: (_botId, choices) => {
                storedChoices = choices;

                return Promise.resolve();
            },
            getEfforts: () => Promise.resolve(storedEfforts),
            setEfforts: (_botId, efforts) => {
                storedEfforts = efforts;

                return Promise.resolve();
            },
            getProviderChoice: (botId, providerId) => Promise.resolve(providerChoices.get(`${botId}:${providerId}`)),
            setProviderChoice: vi.fn((botId: string, providerId: ProviderId, choice: ProviderModelChoice) => {
                providerChoices.set(`${botId}:${providerId}`, choice);

                return Promise.resolve();
            }),
        },
        modelCatalogs,
        hasBot: botId => Promise.resolve(botId === 'bot-1'),
        permissionModes,
        setupBotId: 'setup-bot',
    });

    return { request: (path, init) => app.request(path, init), dependencies };
}

function putJson(body: unknown): RequestInit {
    return { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

describe('provider routes', () => {
    it('checks disconnect targets and keeps CLI errors private', async () => {
        using warn = vi.spyOn(console, 'warn')
            .mockImplementation(() => undefined);
        const { request, dependencies } = createTestApp(['claude']);
        const disconnect = vi.fn<() => Promise<boolean>>()
            .mockResolvedValueOnce(false)
            .mockRejectedValueOnce(new ProviderDisconnectError('signInInProgress'))
            .mockRejectedValueOnce(new Error('private'))
            .mockResolvedValue(true);
        const send = (provider: string): Response | Promise<Response> => request('/api/providers/disconnect', { ...putJson({ provider }), method: 'POST' });

        dependencies.disconnect = disconnect;
        expect((await send('cursor')).status)
            .toBe(400);
        expect((await send('claude')).status)
            .toBe(409);
        const signingIn = await send('claude');

        expect(signingIn.status)
            .toBe(409);
        expect(await signingIn.json())
            .toEqual({ error: 'Finish this provider\'s sign-in before disconnecting it.' });
        const failed = await send('claude');

        expect(failed.status)
            .toBe(502);
        expect(await failed.text())
            .not.toContain('private');
        expect((await send('claude')).status)
            .toBe(200);
        expect(disconnect)
            .toHaveBeenCalledTimes(4);
        expect(warn.mock.calls)
            .toEqual([
                ['Provider disconnect failed for claude: provider busy.'],
                ['Provider disconnect failed for claude: signInInProgress.'],
                ['Provider disconnect failed for claude: unexpected.'],
            ]);
    });

    it('does not run a usage CLI for a disconnected chat', async () => {
        const { request, dependencies } = createTestApp([]);

        dependencies.isDisconnected = () => true;
        dependencies.usageOf = vi.fn();
        const response = await request('/api/bots/bot-1/usage');

        expect(await response.json())
            .toMatchObject({ isDisconnected: true, windows: [] });
        expect(dependencies.usageOf)
            .not.toHaveBeenCalled();
    });

    it('serves the plan usage and an empty list without a usage source', async () => {
        const { request, dependencies } = createTestApp(['claude']);
        const empty = await request('/api/providers/usage');

        expect(await empty.json())
            .toEqual([]);

        const summaries = [{ provider: 'claude', label: 'Claude', hasSource: true, windows: [] }];

        dependencies.usage = () => Promise.resolve(summaries);
        const served = await request('/api/providers/usage');

        expect(await served.json())
            .toEqual(summaries);
    });

    it('answers 500 when the usage cannot be read', async () => {
        const { request, dependencies } = createTestApp(['claude']);

        dependencies.usage = () => Promise.reject(new Error('boom'));
        const failed = await request('/api/providers/usage');

        expect(failed.status)
            .toBe(500);
    });

    it('serves the plan usage of the provider the bot runs on, and of no other', async () => {
        const { request, dependencies } = createTestApp(['claude', 'chatgpt'], null, 'chatgpt');
        const summary = { provider: 'chatgpt', label: 'ChatGPT', hasSource: true, windows: [{ label: 'Weekly limit', usedPercent: 40, resetsAt: null, resetsText: null }] };
        const usageOf = vi.fn(() => Promise.resolve(summary));

        dependencies.usageOf = usageOf;
        const served = await request('/api/bots/bot-1/usage');

        expect(await served.json())
            .toEqual(summary);
        expect(usageOf.mock.calls)
            .toEqual([['chatgpt']]);
    });

    it('names the provider of the bot when the server cannot read any usage', async () => {
        const { request } = createTestApp(['claude']);
        const served = await request('/api/bots/bot-1/usage');

        expect(await served.json())
            .toEqual({ provider: 'claude', label: 'Claude', hasSource: false, windows: [] });
    });

    it('answers 404 for the usage of an unknown bot and 500 when it cannot be read', async () => {
        const { request, dependencies } = createTestApp(['claude']);

        dependencies.usageOf = () => Promise.reject(new Error('boom'));
        const unknown = await request('/api/bots/nobody/usage');
        const failed = await request('/api/bots/bot-1/usage');

        expect([unknown.status, failed.status])
            .toEqual([404, 500]);
    });

    it('saves the permission mode of a bot and answers with it', async () => {
        const { request } = createTestApp(['claude']);

        const saved = await request('/api/bots/bot-1/provider/permission-mode', putJson({ mode: 'yolo' }));
        const body = await saved.json() as { permissionMode: string };

        expect(body.permissionMode)
            .toBe('yolo');
    });

    it.each([{ mode: 'everything' }, {}])('refuses a permission mode that is not known: %j', async (payload) => {
        const { request } = createTestApp(['claude']);

        const refused = await request('/api/bots/bot-1/provider/permission-mode', putJson(payload));

        expect(refused.status)
            .toBe(400);
    });

    it('refuses a permission mode for a bot that does not exist', async () => {
        const { request } = createTestApp(['claude']);

        const refused = await request('/api/bots/nobody/provider/permission-mode', putJson({ mode: 'yolo' }));

        expect(refused.status)
            .toBe(404);
    });

    it('answers the provider of a bot and its model', async () => {
        const { request } = createTestApp(['claude'], 'sonnet');

        const response = await request('/api/bots/bot-1/provider');

        expect(response.status)
            .toBe(200);
        expect(await response.json())
            .toMatchObject({ provider: 'claude', label: 'Claude', model: 'sonnet', selectedModel: 'sonnet', selectedEffort: null, permissionMode: 'auto' });
    });

    it('lists the providers of the server with the state of each', async () => {
        const { request } = createTestApp(['claude', 'gemini']);

        const response = await request('/api/providers');

        expect(await response.json())
            .toEqual([
                { id: 'claude', label: 'Claude', isConnected: true },
                { id: 'chatgpt', label: 'ChatGPT', isConnected: false },
                { id: 'gemini', label: 'Gemini', isConnected: true },
            ]);
    });

    it('checks the sign-ins once for calls close together, and the switch trusts a provider seen as connected', async () => {
        const { request, dependencies } = createTestApp(['claude', 'gemini']);
        const connectedSpy = vi.spyOn(dependencies, 'connected');

        await request('/api/providers');
        await request('/api/providers');
        await request('/api/bots/bot-1/provider', putJson({ provider: 'gemini' }));

        expect(connectedSpy)
            .toHaveBeenCalledTimes(1);
    });

    it('checks again before it refuses a provider the last check saw as not connected', async () => {
        const { request, dependencies } = createTestApp(['claude']);
        const connectedSpy = vi.spyOn(dependencies, 'connected');

        await request('/api/providers');
        connectedSpy.mockResolvedValue(['claude', 'gemini']);
        const response = await request('/api/bots/bot-1/provider', putJson({ provider: 'gemini' }));

        expect(response.status)
            .toBe(200);
        expect(connectedSpy)
            .toHaveBeenCalledTimes(2);
    });

    it('answers 404 for a bot that does not exist', async () => {
        const { request } = createTestApp(['claude']);

        const response = await request('/api/bots/missing/provider');

        expect(response.status)
            .toBe(404);
    });

    it('switches the bot to a connected provider', async () => {
        const { request, dependencies } = createTestApp(['claude', 'gemini']);

        const response = await request('/api/bots/bot-1/provider', putJson({ provider: 'gemini' }));

        expect(response.status)
            .toBe(200);
        expect(dependencies.setProvider)
            .toHaveBeenCalledWith('bot-1', 'gemini');
    });

    it('lists and saves only the model and effort advertised for the current provider', async () => {
        const modelCatalogs = new ProviderModelCatalogs();

        modelCatalogs.set('chatgpt', {
            models: [
                { id: 'gpt-6-luna', label: 'GPT-6 Luna', efforts: ['low', 'medium'] },
                { id: 'gpt-6-astra', label: 'GPT-6 Astra', efforts: ['high'] },
            ],
            defaultModel: 'gpt-6-astra',
            defaultEffort: 'high',
        });
        const { request } = createTestApp(['chatgpt'], null, 'chatgpt', modelCatalogs);

        const summary = await request('/api/bots/bot-1/provider');
        const saved = await request('/api/bots/bot-1/provider/model', putJson({ model: 'gpt-6-luna', effort: 'low' }));
        const invalidModel = await request('/api/bots/bot-1/provider/model', putJson({ model: 'sonnet', effort: null }));
        const invalidEffort = await request('/api/bots/bot-1/provider/model', putJson({ model: 'gpt-6-luna', effort: 'high' }));

        expect((await summary.json() as { modelOptions: unknown[] }).modelOptions)
            .toHaveLength(2);
        expect(await saved.json())
            .toMatchObject({ model: 'gpt-6-luna', selectedModel: 'gpt-6-luna', selectedEffort: 'low' });
        expect([invalidModel.status, invalidEffort.status])
            .toEqual([400, 400]);

        modelCatalogs.clear('chatgpt');
        const afterAuthChange = await request('/api/bots/bot-1/provider');

        expect(await afterAuthChange.json())
            .toMatchObject({ model: null, modelOptions: [] });
    });

    it('refuses a provider that is not connected, not on this server or not a provider', async () => {
        const { request, dependencies } = createTestApp(['claude']);

        const notConnected = await request('/api/bots/bot-1/provider', putJson({ provider: 'gemini' }));
        const notOnServer = await request('/api/bots/bot-1/provider', putJson({ provider: 'kimi' }));
        const notAProvider = await request('/api/bots/bot-1/provider', putJson({ provider: 'nothing' }));
        const noBody = await request('/api/bots/bot-1/provider', putJson({}));

        expect([notConnected.status, notOnServer.status, notAProvider.status, noBody.status])
            .toEqual([400, 400, 400, 400]);
        expect(dependencies.setProvider)
            .not
            .toHaveBeenCalled();
    });

    it('posts the provider list in the setup chat and names that bot', async () => {
        const { request, dependencies } = createTestApp(['claude']);

        const response = await request('/api/providers/connect', { method: 'POST' });

        expect(await response.json())
            .toEqual({ botId: 'setup-bot' });
        expect(dependencies.offerProviders)
            .toHaveBeenCalledTimes(1);
    });

    it('offers the Claude models and efforts and saves them as the chat choices of the bot', async () => {
        const { request } = createTestApp(['claude']);

        const first = await request('/api/bots/bot-1/provider');
        const summary = await first.json() as BotProviderSummary;

        expect(summary.modelOptions.map(option => option.label))
            .toEqual(['Fable', 'Opus', 'Sonnet', 'Haiku']);
        expect(summary.effortOptions)
            .toEqual(['low', 'medium', 'high', 'xhigh', 'max']);

        const saved = await request('/api/bots/bot-1/provider/model', putJson({ model: 'haiku', effort: 'low' }));
        const savedSummary = await saved.json() as BotProviderSummary;

        expect(savedSummary.selectedModel)
            .toBe('haiku');
        expect(savedSummary.selectedEffort)
            .toBe('low');

        const refused = await Promise.all([
            request('/api/bots/bot-1/provider/model', putJson({ model: 'gpt-6' })),
            request('/api/bots/bot-1/provider/model', putJson({ effort: 'huge' })),
        ]);

        expect(refused.map(response => response.status))
            .toEqual([400, 400]);
    });

    it('offers the models the Claude CLI listed, each with its own efforts', async () => {
        const catalogs = new ProviderModelCatalogs();

        catalogs.set('claude', { models: [{ id: 'opus', label: 'Opus 5.5', efforts: ['low', 'high'] }], defaultModel: null, defaultEffort: null });
        const { request } = createTestApp(['claude'], 'opus', 'claude', catalogs);
        const response = await request('/api/bots/bot-1/provider');
        const summary = await response.json() as BotProviderSummary;

        expect(summary.modelOptions.map(option => option.label))
            .toEqual(['Opus 5.5']);
        expect(summary.effortOptions)
            .toEqual(['low', 'high']);
    });

    it('applies live model changes on save and reports the real answering model and effort when live change is not possible', async () => {
        let savedModel: string | null = 'sonnet';
        let savedEffort: EffortChoices['chat'] = 'medium';
        let liveModel: string | null = 'claude-opus-5-6';
        let liveRequestedModel: string | null = 'opus';
        let liveEffort: string | null = 'low';
        let canSwitchModel = true;
        let canSwitchEffort = true;
        const onModelChoiceChanged = vi.fn(() => {
            if (canSwitchModel) {
                liveRequestedModel = savedModel;
                liveModel = savedModel === 'haiku' ? 'claude-haiku-5-5' : 'claude-sonnet-5-6';
            }

            if (canSwitchEffort && savedEffort !== null) {
                liveEffort = savedEffort;
            }

            return Promise.resolve();
        });
        const app = createProviderRoutes({
            providers: {
                available: ['claude'],
                connected: () => Promise.resolve(['claude']),
                providerFor: () => Promise.resolve('claude'),
                setProvider: () => Promise.resolve(),
                offerProviders: () => Promise.resolve(),
            },
            modelStore: {
                get: () => Promise.resolve({ chat: savedModel, routines: null, checkins: null, webhooks: null, search: null, browsing: null, documents: null }),
                set: (_botId, choices) => {
                    savedModel = choices.chat;

                    return Promise.resolve();
                },
                getEfforts: () => Promise.resolve({ chat: savedEffort, routines: null, checkins: null, webhooks: null, search: null, browsing: null, documents: null }),
                setEfforts: (_botId, efforts) => {
                    savedEffort = efforts.chat;

                    return Promise.resolve();
                },
                getProviderChoice: () => Promise.resolve(undefined),
                setProviderChoice: () => Promise.resolve(),
            },
            hasBot: () => Promise.resolve(true),
            permissionModes: { get: () => Promise.resolve('ask'), set: () => Promise.resolve() },
            setupBotId: 'setup-bot',
            getLiveRuntime: () => ({
                provider: 'claude',
                model: liveModel,
                requestedModel: liveRequestedModel,
                effort: liveEffort,
                canSwitchModel,
                canSwitchEffort,
            }),
            onModelChoiceChanged,
        });

        // While live process runs Opus/low and chat is Sonnet/medium, summary reports real answering runtime.
        const initial = await (await app.request('http://localhost/api/bots/bot-1/provider')).json() as BotProviderSummary;

        expect(initial.liveRuntime)
            .toEqual({
                model: 'claude-opus-5-6',
                effort: 'low',
                note: 'Your next chat message switches this session to your choice.',
            });

        // Saving Haiku + high applies live: liveRuntime matches choice, so no mismatch note is shown.
        const switched = await (await app.request('http://localhost/api/bots/bot-1/provider/model', putJson({ model: 'haiku', effort: 'high' }))).json() as BotProviderSummary;

        expect(onModelChoiceChanged)
            .toHaveBeenCalledWith('bot-1');
        expect(switched.liveRuntime)
            .toBeUndefined();

        // Clearing effort to provider default cannot apply live: summary shows real active effort and when choice takes effect.
        const cleared = await (await app.request('http://localhost/api/bots/bot-1/provider/model', putJson({ model: 'haiku', effort: null }))).json() as BotProviderSummary;

        expect(cleared.liveRuntime)
            .toEqual({
                model: 'claude-haiku-5-5',
                effort: 'high',
                note: 'Takes effect when the current session and its background work finish.',
            });

        // When live switching is unsupported altogether, model mismatch also shows the finish note.
        canSwitchModel = false;
        canSwitchEffort = false;
        const unsupported = await (await app.request('http://localhost/api/bots/bot-1/provider/model', putJson({ model: 'sonnet', effort: 'low' }))).json() as BotProviderSummary;

        expect(unsupported.liveRuntime)
            .toEqual({
                model: 'claude-haiku-5-5',
                effort: 'high',
                note: 'Takes effect when the current session and its background work finish.',
            });

        // GET /api/bots/:id/usage uses the live running model and effort (shortened) rather than the saved choice.
        const liveUsage = await (await app.request('http://localhost/api/bots/bot-1/usage')).json() as { activeModel?: string | null; activeEffort?: string | null };

        expect(liveUsage.activeModel)
            .toBe('Haiku');
        expect(liveUsage.activeEffort)
            .toBe('high');
    });

    it('reports the chosen short model and effort on /usage before the first turn', async () => {
        const { request } = createTestApp(['claude'], 'sonnet');

        await request('/api/bots/bot-1/provider/model', putJson({ model: 'sonnet', effort: 'medium' }));
        const usage = await (await request('/api/bots/bot-1/usage')).json() as { activeModel?: string | null; activeEffort?: string | null };

        expect(usage.activeModel)
            .toBe('Sonnet');
        expect(usage.activeEffort)
            .toBe('medium');
    });

    it('reads the connected providers again right after a sign-in changed', async () => {
        const connected: ProviderId[] = [];
        let version = 1;
        const { request, dependencies } = createTestApp(connected);

        dependencies.connected = () => Promise.resolve([...connected]);
        dependencies.connectionVersion = () => version;

        await request('/api/providers');
        connected.push('claude');

        const kept = await request('/api/providers');
        const keptList = await kept.json() as ProviderChoiceSummary[];

        expect(keptList.find(provider => provider.id === 'claude')?.isConnected)
            .toBe(false);

        version = 2;

        const fresh = await request('/api/providers');
        const freshList = await fresh.json() as ProviderChoiceSummary[];

        expect(freshList.find(provider => provider.id === 'claude')?.isConnected)
            .toBe(true);
    });

    it('goes to the provider the owner picked and refuses one this server does not run', async () => {
        const { request, dependencies } = createTestApp(['claude']);
        const headers = { 'Content-Type': 'application/json' };

        const picked = await request('/api/providers/connect', { method: 'POST', headers, body: JSON.stringify({ provider: 'claude' }) });
        const unknown = await request('/api/providers/connect', { method: 'POST', headers, body: JSON.stringify({ provider: 'nothing' }) });

        expect(picked.status)
            .toBe(200);
        expect(unknown.status)
            .toBe(400);
        expect(dependencies.offerProviders)
            .toHaveBeenCalledTimes(1);
        expect(dependencies.offerProviders)
            .toHaveBeenCalledWith('claude');
    });

    it('supports listing, adding, switching, renaming and disconnecting multiple accounts of one provider', async () => {
        const { request, dependencies } = createTestApp(['claude']);
        const headers = { 'Content-Type': 'application/json' };
        let currentConnected = ['claude', 'claude--work'];
        let workLabel = 'Work';

        dependencies.connected = () => Promise.resolve(currentConnected);
        dependencies.listAccounts = () => Promise.resolve([
            { id: 'claude', baseProvider: 'claude', label: 'Claude (Personal)', accountLabel: 'Personal', isAdditionalAccount: false },
            { id: 'claude--work', baseProvider: 'claude', label: `Claude (${workLabel})`, accountLabel: workLabel, isAdditionalAccount: true },
            { id: 'chatgpt', baseProvider: 'chatgpt', label: 'ChatGPT', isAdditionalAccount: false },
        ]);
        dependencies.renameAccount = (accountId, label) => {
            if (accountId !== 'claude--work') {
                return Promise.resolve(undefined);
            }

            workLabel = label;

            return Promise.resolve({
                id: 'claude--work',
                baseProvider: 'claude',
                label: `Claude (${label})`,
                accountLabel: label,
                isAdditionalAccount: true,
            });
        };
        dependencies.offerProviders = vi.fn(() => Promise.resolve('claude--lab'));
        dependencies.disconnect = vi.fn((accountId) => {
            currentConnected = currentConnected.filter(id => id !== accountId);

            return Promise.resolve(true);
        });

        const listRes = await request('/api/providers');
        const listed = await listRes.json() as ProviderChoiceSummary[];

        expect(listed)
            .toEqual([
                { id: 'claude', accountLabel: 'Personal', label: 'Claude (Personal)', isConnected: true },
                { id: 'claude--work', baseProvider: 'claude', accountLabel: 'Work', isAdditionalAccount: true, label: 'Claude (Work)', isConnected: true },
                { id: 'chatgpt', label: 'ChatGPT', isConnected: false },
            ]);

        const addRes = await request('/api/providers/connect', {
            method: 'POST',
            headers,
            body: JSON.stringify({ provider: 'claude', addAccount: true, accountLabel: 'Lab' }),
        });

        expect(addRes.status)
            .toBe(200);
        expect(await addRes.json())
            .toEqual({ botId: 'setup-bot', accountId: 'claude--lab' });
        expect(dependencies.offerProviders)
            .toHaveBeenCalledWith('claude', { accountLabel: 'Lab', addAccount: true });

        const switchRes = await request('/api/bots/bot-1/provider', putJson({ provider: 'claude--work' }));

        expect(switchRes.status)
            .toBe(200);
        expect(dependencies.setProvider)
            .toHaveBeenCalledWith('bot-1', 'claude--work');

        const renameRes = await request('/api/providers/accounts/claude--work', {
            method: 'PATCH',
            headers,
            body: JSON.stringify({ label: 'Team' }),
        });

        expect(renameRes.status)
            .toBe(200);
        expect(await renameRes.json())
            .toEqual({ id: 'claude--work', baseProvider: 'claude', accountLabel: 'Team', isAdditionalAccount: true, label: 'Claude (Team)', isConnected: true });

        const emptyExtraRename = await request('/api/providers/accounts/claude--work', {
            method: 'PATCH',
            headers,
            body: JSON.stringify({ label: '   ' }),
        });

        expect(emptyExtraRename.status)
            .toBe(400);

        const disconnectRes = await request('/api/providers/disconnect', {
            method: 'POST',
            headers,
            body: JSON.stringify({ provider: 'claude--work' }),
        });

        expect(disconnectRes.status)
            .toBe(200);
        expect(dependencies.disconnect)
            .toHaveBeenCalledWith('claude--work');
        expect(currentConnected)
            .toEqual(['claude']);
    });

    it('streams providers and plan usage progressively over SSE', async () => {
        const { request, dependencies } = createTestApp(['claude', 'gemini']);

        dependencies.usageStream = (providers, onSummary) => {
            providers.forEach((provider) => {
                onSummary({
                    provider,
                    label: provider === 'claude' ? 'Claude' : 'Gemini',
                    hasSource: true,
                    windows: [{ label: 'Session', usedPercent: 25, resetsAt: null, resetsText: null }],
                });
            });

            return Promise.resolve();
        };

        const providerStream = await request('/api/providers/stream');
        const providerText = await providerStream.text();

        expect(providerStream.status)
            .toBe(200);
        expect(providerStream.headers.get('content-type'))
            .toContain('text/event-stream');
        expect(providerText)
            .toContain('event: snapshot');
        expect(providerText)
            .toContain('event: done');

        const usageStream = await request('/api/providers/usage/stream?priority=gemini');
        const usageText = await usageStream.text();

        expect(usageStream.status)
            .toBe(200);
        expect(usageText)
            .toContain('event: plan');
        expect(usageText.indexOf('"provider":"gemini"'))
            .toBeLessThan(usageText.indexOf('"provider":"claude"'));
        expect(usageText)
            .toContain('event: done');
    });
});

describe('modelFor', () => {
    it('shows only the models the provider takes', () => {
        expect(modelFor('claude', 'sonnet'))
            .toBe('sonnet');
        expect(modelFor('claude', 'gemini-3.8-flash-low'))
            .toBeNull();
        expect(modelFor('gemini', 'gemini-3.8-flash-low'))
            .toBe('gemini-3.8-flash-low');
        expect(modelFor('gemini', 'sonnet'))
            .toBeNull();
        expect(modelFor('chatgpt', 'sonnet'))
            .toBeNull();
        expect(modelFor('grok', 'sonnet'))
            .toBeNull();
        expect(modelFor('claude', null))
            .toBeNull();
    });
});
