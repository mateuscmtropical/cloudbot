import { describe, expect, it, vi } from 'vitest';

import {
    AiMemoryProfileClient,
    DO_NOT_RECORD_PATH,
    MemoryProfileForbiddenError,
    MemoryProfileUnavailableError,
    MemoryProfileValidationError,
    formatDoNotRecordMarkdown,
    parseDoNotRecordMarkdown,
    validateDeletableProfileEntryPath,
} from './AiMemoryProfileClient.ts';

describe('AiMemoryProfileClient helpers', () => {
    it('parses and formats profile/_do_not_record.md without losing rules', () => {
        const markdown = [
            '# Do not record',
            '',
            '- salary',
            '* "personal phone"',
            '1. `medical notes`',
            '```',
            '- ignored inside fence',
            '```',
            '- salary',
        ].join('\n');

        expect(parseDoNotRecordMarkdown(markdown))
            .toEqual(['salary', 'personal phone', 'medical notes']);
        expect(formatDoNotRecordMarkdown(['  salary\n', 'medical notes', 'salary']))
            .toBe('# Do not record\n\n- salary\n- medical notes\n');
    });

    it('rejects invalid profile entry paths and normalized variants of the blocklist itself', () => {
        expect(validateDeletableProfileEntryPath('profile/style.md'))
            .toBe('profile/style.md');
        expect(() => validateDeletableProfileEntryPath(DO_NOT_RECORD_PATH))
            .toThrow(MemoryProfileValidationError);
        expect(() => validateDeletableProfileEntryPath('profile/./_do_not_record.md'))
            .toThrow(MemoryProfileValidationError);
        expect(() => validateDeletableProfileEntryPath('profile//_do_not_record.md'))
            .toThrow(MemoryProfileValidationError);
        expect(() => validateDeletableProfileEntryPath('PROFILE/_do_not_record.md'))
            .toThrow(MemoryProfileValidationError);
        expect(() => validateDeletableProfileEntryPath('profile/../_rules/a.md'))
            .toThrow(MemoryProfileValidationError);
        expect(() => validateDeletableProfileEntryPath('_rules/safety.md'))
            .toThrow(MemoryProfileValidationError);
    });

    it('rejects credential values in the profile blocklist', () => {
        expect(() => formatDoNotRecordMarkdown(['password: demo-only']))
            .toThrow(MemoryProfileValidationError);
    });
});

describe('AiMemoryProfileClient', () => {
    it('keeps personal profile disabled in shared groups and rejects mutations', async () => {
        const fetchMock = vi.fn<typeof fetch>();
        const client = new AiMemoryProfileClient({
            aiMemory: { serverBaseUrl: () => 'http://127.0.0.1:9226', isReady: () => true },
            isGroup: true,
            fetchFunction: fetchMock,
        });

        const overview = await client.readOverview();

        expect(overview.enabled)
            .toBe(false);
        expect(overview.isGroup)
            .toBe(true);
        expect(fetchMock)
            .not.toHaveBeenCalled();

        await expect(client.saveDoNotRecord(['salary']))
            .rejects.toBeInstanceOf(MemoryProfileForbiddenError);
        await expect(client.deleteEntry('profile/style.md'))
            .rejects.toBeInstanceOf(MemoryProfileForbiddenError);
    });

    it('reads status, entries and blocklist and supports saving and forgetting entries', async () => {
        let storedBlocklist = '# Do not record\n\n- salary\n';
        let entries = [
            { path: 'profile/style.md', category: 'style', statement: 'Prefer short replies.' },
        ];
        const fetchMock = vi.fn<typeof fetch>()
            .mockImplementation((input, init) => {
                const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

                if (url.endsWith('/admin/profile/status')) {
                    return Promise.resolve(new Response(JSON.stringify({
                        enabled: 'true',
                        scope: { workspace: 'default', project: '_global' },
                        entries: entries.length,
                        digest_bytes: 120,
                        do_not_record: ['config-rule'],
                    }), { status: 200 }));
                }

                if (url.endsWith('/admin/profile/list')) {
                    return Promise.resolve(new Response(JSON.stringify({
                        scope: { workspace: 'default', project: '_global' },
                        entries,
                    }), { status: 200 }));
                }

                if (url.includes('/admin/read-page')) {
                    return Promise.resolve(new Response(JSON.stringify({ body: storedBlocklist }), { status: 200 }));
                }

                if (url.endsWith('/admin/write-page')) {
                    const rawBody = typeof init?.body === 'string' ? init.body : '{}';
                    const parsed = JSON.parse(rawBody) as { path: string; body: string };

                    expect(parsed.path)
                        .toBe(DO_NOT_RECORD_PATH);
                    storedBlocklist = parsed.body;

                    return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
                }

                if (url.endsWith('/admin/delete-page')) {
                    const rawBody = typeof init?.body === 'string' ? init.body : '{}';
                    const parsed = JSON.parse(rawBody) as { path: string };

                    entries = entries.filter(entry => entry.path !== parsed.path);

                    return Promise.resolve(new Response(JSON.stringify({ deleted: true }), { status: 200 }));
                }

                return Promise.resolve(new Response('not found', { status: 404 }));
            });

        const client = new AiMemoryProfileClient({
            aiMemory: { serverBaseUrl: () => 'http://127.0.0.1:9226', isReady: () => true },
            isGroup: false,
            fetchFunction: fetchMock,
        });

        const initial = await client.readOverview();

        expect(initial.enabled)
            .toBe(true);
        expect(initial.entries)
            .toHaveLength(1);
        expect(initial.doNotRecord)
            .toEqual(['salary', 'config-rule']);

        const updatedBlocklist = await client.saveDoNotRecord(['salary', 'health']);

        expect(updatedBlocklist.doNotRecord)
            .toEqual(['salary', 'health', 'config-rule']);

        const afterDelete = await client.deleteEntry('profile/style.md');

        expect(afterDelete.entries)
            .toEqual([]);
    });

    it('reports unavailable when the local memory server is offline or unreachable', async () => {
        const offlineClient = new AiMemoryProfileClient({
            aiMemory: { serverBaseUrl: () => 'http://127.0.0.1:9226', isReady: () => false },
            isGroup: false,
        });

        const offlineOverview = await offlineClient.readOverview();

        expect(offlineOverview.unavailableReason)
            .toContain('starting up');
        await expect(offlineClient.saveDoNotRecord(['a']))
            .rejects.toBeInstanceOf(MemoryProfileUnavailableError);

        const unreachableClient = new AiMemoryProfileClient({
            aiMemory: { serverBaseUrl: () => 'http://127.0.0.1:9226', isReady: () => true },
            isGroup: false,
            fetchFunction: vi.fn<typeof fetch>()
                .mockRejectedValue(new Error('ECONNREFUSED')),
        });

        const unreachableOverview = await unreachableClient.readOverview();

        expect(unreachableOverview.unavailableReason)
            .toContain('Could not read the owner profile');
    });

    it('parses applies_to arrays, string enabled="false", and surfaces partial /admin/profile/list failures', async () => {
        const arrayFetch = vi.fn<typeof fetch>()
            .mockImplementation((input) => {
                const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

                if (url.endsWith('/admin/profile/status')) {
                    return Promise.resolve(new Response(JSON.stringify({
                        enabled: 'false',
                        entries: 1,
                        digest_bytes: 120,
                        scope: { workspace: 'cloudbot', project: '_profile' },
                    }), { status: 200 }));
                }

                if (url.endsWith('/admin/profile/list')) {
                    return Promise.resolve(new Response(JSON.stringify({
                        entries: [{
                            path: 'profile/stack.md',
                            category: 'tooling',
                            statement: 'Prefer strict types.',
                            applies_to: ['rust', 'typescript'],
                        }],
                    }), { status: 200 }));
                }

                return Promise.resolve(new Response('not found', { status: 404 }));
            });

        const client = new AiMemoryProfileClient({
            aiMemory: { serverBaseUrl: () => 'http://127.0.0.1:9226', isReady: () => true },
            isGroup: false,
            fetchFunction: arrayFetch,
        });
        const overview = await client.readOverview();

        expect(overview.enabled)
            .toBe(false);
        expect(overview.entries[0]?.appliesTo)
            .toBe('rust, typescript');

        const partialFailFetch = vi.fn<typeof fetch>()
            .mockImplementation((input) => {
                const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

                if (url.endsWith('/admin/profile/status')) {
                    return Promise.resolve(new Response(JSON.stringify({ enabled: true, entries: 3 }), { status: 200 }));
                }

                return Promise.resolve(new Response('error', { status: 500 }));
            });
        const partialClient = new AiMemoryProfileClient({
            aiMemory: { serverBaseUrl: () => 'http://127.0.0.1:9226', isReady: () => true },
            isGroup: false,
            fetchFunction: partialFailFetch,
        });
        const partialOverview = await partialClient.readOverview();

        expect(partialOverview.unavailableReason)
            .toContain('Could not read the owner profile');
    });
});
