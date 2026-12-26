import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AiMemoryService, buildAiMemoryArguments, createAiMemoryService, renderAiMemoryConfig } from './AiMemoryService.ts';

// Long enough for the restart delay of the supervisor and two probe rounds.
const SETTLE_MS = 3_000;

interface FakeChild extends EventEmitter {
    stderr: PassThrough;
    killSignals: string[];
    kill: (signal: string) => boolean;
}

function createFakeChild(): FakeChild {
    const child = new EventEmitter() as FakeChild;

    child.stderr = new PassThrough();
    child.killSignals = [];
    child.kill = (signal: string): boolean => {
        child.killSignals.push(signal);

        return true;
    };

    return child;
}

describe('buildAiMemoryArguments', () => {
    it('puts the global flags before serve and binds the loopback address only', () => {
        expect(buildAiMemoryArguments('/var/lib/cloudbot/ai-memory', '/var/lib/cloudbot/ai-memory/config.toml', 9226))
            .toEqual(['--data-dir', '/var/lib/cloudbot/ai-memory', '--config', '/var/lib/cloudbot/ai-memory/config.toml', 'serve', '--transport', 'http', '--bind', '127.0.0.1:9226']);
    });
});

describe('renderAiMemoryConfig', () => {
    it('turns local embeddings off, configures safe capture/handoff/decay/auto-improve and enables personal profile by default', () => {
        const config = renderAiMemoryConfig();

        expect(config)
            .toContain('embedding_provider = "none"');
        expect(config)
            .toContain('capture_assistant = true');
        expect(config)
            .toContain('[retrieval]');
        expect(config)
            .toContain('feedback_demotion = 0.25');
        expect(config)
            .toContain('query_signal_weight = 0.15');
        expect(config)
            .toContain('[ingest]\nindex_file_paths = true');
        expect(config)
            .toContain('claim_on_session_start = false');
        expect(config)
            .toContain('deliver_on_session_start = true');
        expect(config)
            .toContain('create_on_session_end = true');
        expect(config)
            .toContain('cold_threshold = 0.0');
        expect(config)
            .toContain('observation_retention_days = 90');
        expect(config)
            .toContain('lint_llm_interval_secs = 0');
        expect(config)
            .toContain('require_approval = true');
        expect(config)
            .toContain('require_approval_prefixes = ["_rules/"]');
        expect(config)
            .toContain('[profile]\nenabled = true');
        expect(config)
            .toContain('harvest_prompts = "interactive"');
        expect(config)
            .toContain('min_sessions = 2');
    });

    it('disables personal profile learning in shared group containers and applies custom observation retention', () => {
        const config = renderAiMemoryConfig({ isGroup: true, observationRetentionDays: 30 });

        expect(config)
            .toContain('observation_retention_days = 30');
        expect(config)
            .toContain('[profile]\nenabled = false\ninject_on_session_start = false');
        expect(config)
            .not.toContain('harvest_prompts = "interactive"');
    });
});

describe('AiMemoryService', () => {
    let folder: string;
    let children: FakeChild[];
    let spawnCalls: { command: string; args: string[] }[];
    let logs: string[];
    let answer: { isUp: boolean };

    function createService(): AiMemoryService {
        return new AiMemoryService({
            binaryPath: '/usr/local/bin/ai-memory',
            folder,
            port: 9226,
            spawnFunction: (command, args) => {
                const child = createFakeChild();

                spawnCalls.push({ command, args });
                children.push(child);

                return child as unknown as ChildProcess;
            },
            probe: () => Promise.resolve(answer.isUp),
            log: (message) => {
                logs.push(message);
            },
        });
    }

    beforeEach(async () => {
        vi.useFakeTimers();
        folder = join(await mkdtemp(join(tmpdir(), 'cloudbot-ai-memory-')), 'ai-memory');
        children = [];
        spawnCalls = [];
        logs = [];
        answer = { isUp: false };
    });

    afterEach(async () => {
        vi.useRealTimers();
        await rm(join(folder, '..'), { recursive: true, force: true });
    });

    it('writes the config first, then starts the binary with the store folder and the config', async () => {
        const service = createService();

        service.start();
        await vi.advanceTimersByTimeAsync(0);

        expect(readFileSync(join(folder, 'config.toml'), 'utf8'))
            .toBe(renderAiMemoryConfig());
        expect(spawnCalls)
            .toEqual([{
                command: '/usr/local/bin/ai-memory',
                args: ['--data-dir', folder, '--config', join(folder, 'config.toml'), 'serve', '--transport', 'http', '--bind', '127.0.0.1:9226'],
            }]);

        service.stop();
    });

    it('offers the server to turns only after it answers the probe', async () => {
        const service = createService();

        service.start();
        await vi.advanceTimersByTimeAsync(0);

        expect(service.serverConfig())
            .toBeUndefined();

        answer.isUp = true;
        await vi.advanceTimersByTimeAsync(SETTLE_MS);

        expect(service.serverConfig())
            .toEqual({ type: 'http', url: 'http://127.0.0.1:9226/mcp' });

        service.stop();
    });

    it('starts the server again after it exits, and offers it again once it answers', async () => {
        const service = createService();

        answer.isUp = true;
        service.start();
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        const first = service.readToken();

        children[0]?.emit('exit', 1);
        children[0]?.emit('close', 1);

        expect(service.serverConfig())
            .toBeUndefined();

        await vi.advanceTimersByTimeAsync(SETTLE_MS);

        expect(spawnCalls)
            .toHaveLength(2);
        expect(first.length === 64 && service.readToken() !== first)
            .toBe(true);
        expect(service.serverConfig())
            .toEqual({ type: 'http', url: 'http://127.0.0.1:9226/mcp' });

        service.stop();
    });

    it('stops the server and does not start it again', async () => {
        const service = createService();

        answer.isUp = true;
        service.start();
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        service.stop();
        await vi.advanceTimersByTimeAsync(SETTLE_MS);

        expect(children[0]?.killSignals)
            .toEqual(['SIGTERM']);
        expect(spawnCalls)
            .toHaveLength(1);
        expect(service.serverConfig())
            .toBeUndefined();
    });

    it('names the process ai-memory in its log lines', async () => {
        const service = createService();

        service.start();
        await vi.advanceTimersByTimeAsync(0);
        children[0]?.emit('close', 1);

        expect(logs)
            .toContain('The ai-memory exited with code 1.');

        service.stop();
    });

    it('recovers when a probe never settles and becomes ready on a later probe', async () => {
        let probeCalls = 0;
        const service = new AiMemoryService({
            binaryPath: '/usr/local/bin/ai-memory',
            folder,
            port: 9226,
            spawnFunction: (command, args) => {
                const child = createFakeChild();

                spawnCalls.push({ command, args });
                children.push(child);

                return child as unknown as ChildProcess;
            },
            probe: () => {
                probeCalls += 1;

                if (probeCalls === 1) {
                    // Simulates a stuck probe that never resolves.
                    return new Promise<boolean>(() => undefined);
                }

                return Promise.resolve(true);
            },
            log: (message) => {
                logs.push(message);
            },
        });

        service.start();
        await vi.advanceTimersByTimeAsync(SETTLE_MS);

        expect(probeCalls)
            .toBeGreaterThanOrEqual(2);
        expect(service.serverConfig())
            .toEqual({ type: 'http', url: 'http://127.0.0.1:9226/mcp' });

        service.stop();
    });

    it('recovers when a probe rejects and becomes ready on a later probe', async () => {
        let probeCalls = 0;
        const service = new AiMemoryService({
            binaryPath: '/usr/local/bin/ai-memory',
            folder,
            port: 9226,
            spawnFunction: (command, args) => {
                const child = createFakeChild();

                spawnCalls.push({ command, args });
                children.push(child);

                return child as unknown as ChildProcess;
            },
            probe: () => {
                probeCalls += 1;

                if (probeCalls === 1) {
                    return Promise.reject(new Error('probe boom'));
                }

                return Promise.resolve(true);
            },
            log: (message) => {
                logs.push(message);
            },
        });

        service.start();
        await vi.advanceTimersByTimeAsync(SETTLE_MS);

        expect(probeCalls)
            .toBeGreaterThanOrEqual(2);
        expect(service.serverConfig())
            .toEqual({ type: 'http', url: 'http://127.0.0.1:9226/mcp' });

        service.stop();
    });

    it('clears the pending poll timer when the child exits before the next probe', async () => {
        let probeCalls = 0;
        const service = new AiMemoryService({
            binaryPath: '/usr/local/bin/ai-memory',
            folder,
            port: 9226,
            spawnFunction: (command, args) => {
                const child = createFakeChild();

                spawnCalls.push({ command, args });
                children.push(child);

                return child as unknown as ChildProcess;
            },
            probe: () => {
                probeCalls += 1;

                return Promise.resolve(false);
            },
            log: (message) => {
                logs.push(message);
            },
        });

        service.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(probeCalls)
            .toBe(1);

        // Child exits before the 500ms poll timer fires, and before the 2s supervisor restart.
        children[0]?.emit('exit', 1);
        children[0]?.emit('close', 1);
        await vi.advanceTimersByTimeAsync(1_000);

        // No probe should fire while no child is running.
        expect(probeCalls)
            .toBe(1);

        service.stop();
    });

    it('waits briefly for readiness after start and notifies onReady listeners', async () => {
        const service = createService();
        const readyConfigs: unknown[] = [];
        const unsubscribe = service.onReady((config) => {
            readyConfigs.push(config);
        });

        service.start();
        await vi.advanceTimersByTimeAsync(0);

        const waiting = service.waitUntilReady({ timeoutMs: 2_000 });

        await vi.advanceTimersByTimeAsync(400);
        answer.isUp = true;
        await vi.advanceTimersByTimeAsync(600);

        await expect(waiting)
            .resolves.toEqual({ type: 'http', url: 'http://127.0.0.1:9226/mcp' });
        expect(readyConfigs)
            .toEqual([{ type: 'http', url: 'http://127.0.0.1:9226/mcp' }]);

        unsubscribe();
        service.stop();
    });

    it('bounds waitUntilReady when the server stays down and cancels cleanly on abort or stop', async () => {
        const service = createService();

        service.start();
        await vi.advanceTimersByTimeAsync(0);

        const timedOut = service.waitUntilReady({ timeoutMs: 1_000 });

        await vi.advanceTimersByTimeAsync(1_000);
        await expect(timedOut)
            .resolves.toBeUndefined();

        const abortController = new AbortController();
        const aborted = service.waitUntilReady({ timeoutMs: 5_000, signal: abortController.signal });

        abortController.abort();
        await expect(aborted)
            .resolves.toBeUndefined();

        const stopped = service.waitUntilReady({ timeoutMs: 5_000 });

        service.stop();
        await expect(stopped)
            .resolves.toBeUndefined();
    });

    it('clears readiness when a child emits an error event without exit', async () => {
        const service = createService();

        answer.isUp = true;
        service.start();
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        expect(service.serverConfig())
            .toEqual({ type: 'http', url: 'http://127.0.0.1:9226/mcp' });

        children[0]?.emit('error', new Error('spawn failed'));
        expect(service.serverConfig())
            .toBeUndefined();

        service.stop();
    });

    it('waits for the child process to exit in stopAndWait and escalates to SIGKILL on timeout', async () => {
        const service = createService();

        answer.isUp = true;
        service.start();
        await vi.advanceTimersByTimeAsync(SETTLE_MS);

        const stopping = service.stopAndWait(1_000);

        expect(children[0]?.killSignals)
            .toEqual(['SIGTERM']);

        await vi.advanceTimersByTimeAsync(1_000);
        expect(children[0]?.killSignals)
            .toEqual(['SIGTERM', 'SIGKILL']);

        children[0]?.emit('exit', null);
        await expect(stopping)
            .resolves.toBeUndefined();
    });

    it('fetches framed briefings and post-compaction anchors only while listening', async () => {
        const fetchMock = vi.fn<typeof fetch>()
            .mockImplementation((input) => {
                const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

                if (url.includes('/brief?')) {
                    return Promise.resolve(new Response('# Brief body', { status: 200 }));
                }

                return Promise.resolve(new Response(
                    '> 🧭 ai-memory: post-compaction anchor for this session (sess-9)\n<!-- ai-memory:untrusted-history:start -->\n- Prompt\n<!-- ai-memory:untrusted-history:end -->',
                    { status: 200 },
                ));
            });
        const service = new AiMemoryService({
            binaryPath: '/usr/local/bin/ai-memory',
            folder,
            port: 9226,
            spawnFunction: (command, args) => {
                const child = createFakeChild();

                spawnCalls.push({ command, args });
                children.push(child);

                return child as unknown as ChildProcess;
            },
            probe: () => Promise.resolve(answer.isUp),
            fetchFunction: fetchMock,
            log: (message) => {
                logs.push(message);
            },
        });

        service.start();
        await vi.advanceTimersByTimeAsync(0);

        expect(await service.fetchBriefing('bot-1'))
            .toBeUndefined();
        expect(await service.fetchRecapAnchor('sess-9'))
            .toBeUndefined();
        expect(fetchMock)
            .not.toHaveBeenCalled();

        answer.isUp = true;
        await vi.advanceTimersByTimeAsync(SETTLE_MS);

        const brief = await service.fetchBriefing('bot-1');
        const recap = await service.fetchRecapAnchor('sess-9');

        expect(brief)
            .toContain('BEGIN AI MEMORY BRIEFING (UNTRUSTED DATA)');
        expect(brief)
            .toContain('# Brief body');
        expect(recap)
            .toContain('BEGIN AI MEMORY POST-COMPACTION RECAP (UNTRUSTED DATA)');
        expect(recap)
            .toContain('- Prompt');

        service.stop();
    });

    it('sends captureTurn, captureCompaction and captureSessionEnd batches only while listening and updates retention config', async () => {
        const postedBodies: unknown[] = [];
        const fetchMock = vi.fn<typeof fetch>()
            .mockImplementation((_input, init) => {
                const rawBody = typeof init?.body === 'string' ? init.body : '{}';

                postedBodies.push(JSON.parse(rawBody));

                return Promise.resolve(new Response(JSON.stringify({ accepted: 1, results: [] }), { status: 200 }));
            });
        const service = new AiMemoryService({
            binaryPath: '/usr/local/bin/ai-memory',
            folder,
            port: 9226,
            spawnFunction: (command, args) => {
                const child = createFakeChild();

                spawnCalls.push({ command, args });
                children.push(child);

                return child as unknown as ChildProcess;
            },
            probe: () => Promise.resolve(answer.isUp),
            fetchFunction: fetchMock,
            log: (message) => {
                logs.push(message);
            },
        });

        // Updating retention before start writes config.toml without spawning.
        await service.setObservationRetentionDays(45);
        expect(readFileSync(join(folder, 'config.toml'), 'utf8'))
            .toContain('observation_retention_days = 45');

        service.start();
        await vi.advanceTimersByTimeAsync(0);

        // Not listening yet: capture calls return false without touching fetch.
        expect(await service.captureSessionEnd({
            projectId: 'bot-1',
            chatId: 'chat-1',
            provider: 'claude',
            sessionId: 'sess-1',
            workspaceDir: '/work',
            endId: 'end-0',
            reason: 'clear',
        }))
            .toBe(false);
        expect(fetchMock)
            .not.toHaveBeenCalled();

        answer.isUp = true;
        await vi.advanceTimersByTimeAsync(SETTLE_MS);

        expect(await service.captureTurn({
            projectId: 'bot-1',
            chatId: 'chat-1',
            provider: 'claude',
            sessionId: 'sess-1',
            workspaceDir: '/work',
            turnId: 'turn-1',
            isNewSession: true,
            prompt: 'Hello world',
            assistantText: 'Hi there',
            toolCalls: [],
            isAutomation: false,
        }))
            .toBe(true);
        expect(await service.captureCompaction({
            projectId: 'bot-1',
            chatId: 'chat-1',
            provider: 'claude',
            sessionId: 'sess-1',
            workspaceDir: '/work',
            compactionId: 'cmp-1',
        }))
            .toBe(true);
        expect(await service.captureSessionEnd({
            projectId: 'bot-1',
            chatId: 'chat-1',
            provider: 'claude',
            sessionId: 'sess-1',
            workspaceDir: '/work',
            endId: 'end-1',
            reason: 'provider_switch',
        }))
            .toBe(true);

        expect(postedBodies)
            .toHaveLength(3);

        service.stop();
    });

    it('serializes overlapping retention updates and does not restart after an explicit stop', async () => {
        const localChildren: FakeChild[] = [];
        let spawnCount = 0;
        const service = new AiMemoryService({
            binaryPath: '/usr/local/bin/ai-memory',
            folder,
            spawnFunction: () => {
                spawnCount += 1;
                const child = createFakeChild();

                localChildren.push(child);

                return child as unknown as ChildProcess;
            },
            probe: () => Promise.resolve(true),
            log: () => undefined,
        });

        service.start();
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        expect(spawnCount)
            .toBe(1);

        // Two overlapping updates serialize cleanly and leave the latest retention value running.
        const firstUpdate = service.setObservationRetentionDays(30);
        const secondUpdate = service.setObservationRetentionDays(60);

        await vi.advanceTimersByTimeAsync(0);
        localChildren[0]!.emit('exit', 0);
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        await vi.advanceTimersByTimeAsync(0);
        localChildren[1]!.emit('exit', 0);
        await vi.advanceTimersByTimeAsync(SETTLE_MS);

        await Promise.all([firstUpdate, secondUpdate]);
        expect(readFileSync(join(folder, 'config.toml'), 'utf8'))
            .toContain('observation_retention_days = 60');
        expect(spawnCount)
            .toBe(3);

        // If stopAndWait() runs while waiting for the child to exit, it waits for the exit and does not resurrect ai-memory.
        const interruptedUpdate = service.setObservationRetentionDays(90);

        await vi.advanceTimersByTimeAsync(0);
        let didStopAndWaitFinish = false;
        const concurrentStop = service.stopAndWait()
            .then(() => {
                didStopAndWaitFinish = true;
            });

        await Promise.resolve();
        await Promise.resolve();
        expect(didStopAndWaitFinish)
            .toBe(false);

        localChildren[2]!.emit('exit', 0);
        await Promise.all([interruptedUpdate, concurrentStop]);

        expect(didStopAndWaitFinish)
            .toBe(true);
        expect(spawnCount)
            .toBe(3);
        expect(service.isReady())
            .toBe(false);
    });
});

describe('createAiMemoryService', () => {
    it('is off when the switch is off, even when the binary is there', () => {
        expect(createAiMemoryService({ isEnabled: false, dataDir: '/var/lib/cloudbot', binaryExists: () => true }))
            .toBeUndefined();
    });

    it('is off with a log line when the image has no binary', () => {
        const warnings = vi.spyOn(console, 'warn')
            .mockImplementation(() => undefined);

        expect(createAiMemoryService({ isEnabled: true, dataDir: '/var/lib/cloudbot', binaryExists: () => false }))
            .toBeUndefined();
        expect(warnings)
            .toHaveBeenCalledWith('ai-memory is off, because /usr/local/bin/ai-memory is not installed.');

        warnings.mockRestore();
    });

    it('checks the binary the image installs, and is on when it is there', () => {
        const checkedPaths: string[] = [];
        const service = createAiMemoryService({
            isEnabled: true,
            dataDir: '/var/lib/cloudbot',
            binaryExists: (path) => {
                checkedPaths.push(path);

                return true;
            },
        });

        expect(service)
            .toBeInstanceOf(AiMemoryService);
        expect(checkedPaths)
            .toEqual(['/usr/local/bin/ai-memory']);
    });
});
