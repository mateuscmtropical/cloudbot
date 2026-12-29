import { describe, expect, it } from 'vitest';

import type { ModelStore } from '../store/ModelStore.ts';
import type { EffortChoices, ModelChoices } from './modelChoices.ts';
import { createModelTools } from './createModelTools.ts';
import type { ModelToolResult } from './createModelTools.ts';
import type { CloudbotTool } from '../agent/createProfileToolServer.ts';
import { ProviderModelCatalogs } from '../providers/ProviderModelCatalogs.ts';
import type { ProviderModelChoice } from '../store/ModelStore.ts';

type ToolHandler = (args: Record<string, unknown>, extra: unknown) => Promise<ModelToolResult>;

const STORED: ModelChoices = { chat: 'haiku', routines: null, checkins: null, webhooks: null, search: null, browsing: null, documents: null };
const STORED_EFFORTS: EffortChoices = { chat: null, routines: 'low', checkins: null, webhooks: null, search: null, browsing: null, documents: null };

interface FakeStore extends Pick<ModelStore, 'get' | 'set' | 'getEfforts' | 'setEfforts'> {
    // The last choices saved, or undefined when nothing was saved.
    saved: () => ModelChoices | undefined;
    savedEfforts: () => EffortChoices | undefined;
}

// Keeps the choices in memory, so the tool is tested without the database.
function createFakeStore(initial: ModelChoices, initialEfforts: EffortChoices = STORED_EFFORTS): FakeStore {
    let current: ModelChoices | undefined;
    let currentEfforts: EffortChoices | undefined;

    return {
        get: () => Promise.resolve(initial),
        set: (_botId: string, choices: ModelChoices) => {
            current = choices;

            return Promise.resolve();
        },
        getEfforts: () => Promise.resolve(initialEfforts),
        setEfforts: (_botId: string, efforts: EffortChoices) => {
            currentEfforts = efforts;

            return Promise.resolve();
        },
        saved: () => current,
        savedEfforts: () => currentEfforts,
    };
}

function findHandler(tools: CloudbotTool[]): ToolHandler {
    const found = (tools as unknown as { name: string; handler: unknown }[]).find(candidate => candidate.name === 'models_set');

    if (found === undefined) {
        throw new Error('No models_set tool');
    }

    return found.handler as ToolHandler;
}

describe('createModelTools', () => {
    it('sets one helper and keeps the stored choices of the other fields', async () => {
        const store = createFakeStore(STORED);
        const setModels = findHandler(createModelTools(store, 'bot-1'));

        const result = await setModels({ browsing: 'sonnet' }, {});

        expect(result.isError)
            .toBeUndefined();
        expect(store.saved())
            .toEqual({ chat: 'haiku', routines: null, checkins: null, webhooks: null, search: null, browsing: 'sonnet', documents: null });
        expect(result.content[0]?.text)
            .toContain('browsing sonnet');
    });

    it('keeps the search, check-ins and webhooks choices when the chat changes', async () => {
        const store = createFakeStore({ ...STORED, search: 'haiku', checkins: 'sonnet', webhooks: 'opus' });
        const setModels = findHandler(createModelTools(store, 'bot-1'));

        await setModels({ chat: 'opus', searchEffort: 'low' }, {});

        expect(store.saved())
            .toMatchObject({ chat: 'opus', search: 'haiku', checkins: 'sonnet', webhooks: 'opus' });
        expect(store.savedEfforts()?.search)
            .toBe('low');
    });

    it('clears a choice when null is passed', async () => {
        const store = createFakeStore(STORED);
        const setModels = findHandler(createModelTools(store, 'bot-1'));

        await setModels({ chat: null }, {});

        expect(store.saved()?.chat)
            .toBeNull();
    });

    it('refuses a model that is not an alias or a full id and saves nothing', async () => {
        const store = createFakeStore(STORED);
        const setModels = findHandler(createModelTools(store, 'bot-1'));

        const result = await setModels({ browsing: 'gpt-4o' }, {});

        expect(result.isError)
            .toBe(true);
        expect(result.content[0]?.text)
            .toContain('The browsing model');
        expect(store.saved())
            .toBeUndefined();
        expect(store.savedEfforts())
            .toBeUndefined();
    });

    it('sets one effort and keeps the stored efforts of the other fields', async () => {
        const store = createFakeStore(STORED);
        const setModels = findHandler(createModelTools(store, 'bot-1'));

        const result = await setModels({ chatEffort: 'max' }, {});

        expect(result.isError)
            .toBeUndefined();
        expect(store.savedEfforts())
            .toEqual({ chat: 'max', routines: 'low', checkins: null, webhooks: null, search: null, browsing: null, documents: null });
        expect(store.saved())
            .toEqual(STORED);
        expect(result.content[0]?.text)
            .toContain('chat haiku (max)');
    });

    it('saves an advertised non-Claude model and effort per provider', async () => {
        const catalogs = new ProviderModelCatalogs();

        catalogs.set('chatgpt', {
            models: [{ id: 'gpt-6-luna', label: 'GPT-6 Luna', efforts: ['low', 'medium'] }],
            defaultModel: 'gpt-6-luna',
            defaultEffort: 'medium',
        });
        const baseStore = createFakeStore(STORED);
        let savedChoice: ProviderModelChoice | undefined;
        const store = {
            ...baseStore,
            getProviderChoice: () => Promise.resolve(savedChoice),
            setProviderChoice: (_botId: string, _provider: 'chatgpt', choice: ProviderModelChoice) => {
                savedChoice = choice;

                return Promise.resolve();
            },
        };
        const setModels = findHandler(createModelTools(store, 'bot-1', {
            providerFor: () => Promise.resolve('chatgpt'),
            modelCatalogs: catalogs,
        }));

        const result = await setModels({ chat: 'gpt-6-luna', chatEffort: 'low' }, {});

        expect(result.isError)
            .toBeUndefined();
        expect(savedChoice)
            .toEqual({ model: 'gpt-6-luna', effort: 'low', defaultModel: 'gpt-6-luna', defaultEffort: 'medium' });
        expect(result.content[0]?.text)
            .toContain('GPT-6 Luna (low)');
        expect(baseStore.saved())
            .toBeUndefined();
    });

    it('accepts Claude aliases and effort on additional Claude accounts even without a loaded catalog', async () => {
        const baseStore = createFakeStore(STORED);
        let savedChoice: ProviderModelChoice | undefined;
        const store = {
            ...baseStore,
            getProviderChoice: () => Promise.resolve(savedChoice),
            setProviderChoice: (_botId: string, _provider: string, choice: ProviderModelChoice) => {
                savedChoice = choice;

                return Promise.resolve();
            },
        };
        const setModels = findHandler(createModelTools(store, 'bot-1', {
            providerFor: () => Promise.resolve('claude--work'),
        }));

        const effortResult = await setModels({ chatEffort: 'high' }, {});

        expect(effortResult.isError)
            .toBeUndefined();
        expect(savedChoice)
            .toEqual({ model: null, effort: 'high', defaultModel: null, defaultEffort: null });

        const modelResult = await setModels({ chat: 'sonnet' }, {});

        expect(modelResult.isError)
            .toBeUndefined();
        expect(savedChoice)
            .toEqual({ model: 'sonnet', effort: 'high', defaultModel: null, defaultEffort: null });

        const invalidResult = await setModels({ chat: 'claude-sonnet 4.6 (fast)' }, {});

        expect(invalidResult.isError)
            .toBe(true);
        expect(savedChoice)
            .toEqual({ model: 'sonnet', effort: 'high', defaultModel: null, defaultEffort: null });
    });

    it('takes a label or an ID with a level, and lists the offered models when refusing', async () => {
        const catalogs = new ProviderModelCatalogs();

        catalogs.set('gemini', {
            models: [
                { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', efforts: ['low', 'medium', 'high'] },
                { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'] },
            ],
            defaultModel: null,
            defaultEffort: null,
        });
        let savedChoice: ProviderModelChoice | undefined;
        const store = {
            ...createFakeStore(STORED),
            getProviderChoice: () => Promise.resolve(savedChoice),
            setProviderChoice: (_botId: string, _provider: 'gemini', choice: ProviderModelChoice) => {
                savedChoice = choice;

                return Promise.resolve();
            },
        };
        const setModels = findHandler(createModelTools(store, 'bot-1', {
            providerFor: () => Promise.resolve('gemini'),
            modelCatalogs: catalogs,
        }));

        await setModels({ chat: 'gemini-4-hydrogen-xhigh' }, {});
        expect(savedChoice)
            .toMatchObject({ model: 'gemini-4-hydrogen', effort: 'xhigh' });

        await setModels({ chat: 'Gemini 4 Hydrogen', chatEffort: 'medium' }, {});
        expect(savedChoice)
            .toMatchObject({ model: 'gemini-4-hydrogen', effort: 'medium' });

        const refused = await setModels({ chat: 'gemini-9' }, {});

        expect(refused.isError)
            .toBe(true);
        expect(refused.content[0]?.text)
            .toContain('gemini-4-hydrogen (low/medium/high/xhigh)');
    });

    it('refuses a model that the current provider does not advertise', async () => {
        const catalogs = new ProviderModelCatalogs();

        catalogs.set('chatgpt', {
            models: [{ id: 'gpt-6-luna', label: 'GPT-6 Luna', efforts: ['low'] }],
            defaultModel: 'gpt-6-luna',
            defaultEffort: null,
        });
        const baseStore = createFakeStore(STORED);
        const store = {
            ...baseStore,
            getProviderChoice: () => Promise.resolve(undefined),
            setProviderChoice: () => Promise.resolve(),
        };
        const setModels = findHandler(createModelTools(store, 'bot-1', {
            providerFor: () => Promise.resolve('chatgpt'),
            modelCatalogs: catalogs,
        }));

        const result = await setModels({ chat: 'sonnet' }, {});

        expect(result.isError)
            .toBe(true);
        expect(result.content[0]?.text)
            .toContain('advertised model list');
        expect(baseStore.saved())
            .toBeUndefined();
    });

    it('clears an effort when null is passed, and says the default', async () => {
        const store = createFakeStore(STORED);
        const setModels = findHandler(createModelTools(store, 'bot-1'));

        const result = await setModels({ routinesEffort: null }, {});

        expect(store.savedEfforts()?.routines)
            .toBeNull();
        expect(result.content[0]?.text)
            .toContain('routines default model (default effort)');
    });

    it('sets a model and its effort in one call', async () => {
        const store = createFakeStore(STORED);
        const setModels = findHandler(createModelTools(store, 'bot-1'));

        await setModels({ documents: 'sonnet', documentsEffort: 'high' }, {});

        expect(store.saved()?.documents)
            .toBe('sonnet');
        expect(store.savedEfforts()?.documents)
            .toBe('high');
    });

    it('refuses an effort level that is not on the list and saves nothing', async () => {
        const store = createFakeStore(STORED);
        const setModels = findHandler(createModelTools(store, 'bot-1'));

        const result = await setModels({ browsing: 'haiku', browsingEffort: 'extreme' }, {});

        expect(result.isError)
            .toBe(true);
        expect(result.content[0]?.text)
            .toContain('The browsing effort');
        expect(store.saved())
            .toBeUndefined();
        expect(store.savedEfforts())
            .toBeUndefined();
    });
});
