import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import type { Mock } from 'vitest';

import type { SpawnFunction } from '../agent/ClaudeCliEngine.ts';
import { PROVIDER_AGENT_WRAPPER, wrapperAgentLaunch } from '../agent/codexAgentLaunch.ts';
import { runCliLogout } from './runCliLogout.ts';

function fakeSpawn(code: number | null, signal?: NodeJS.Signals): Mock<SpawnFunction> {
    return vi.fn<SpawnFunction>(() => {
        const child = new EventEmitter();

        queueMicrotask(() => {
            child.emit('close', code, signal);
        });

        return child as ChildProcess;
    });
}

describe('runCliLogout', () => {
    it.each(['gemini', 'grok', 'cursor'] as const)('runs only the fixed %s logout as the bot', async (provider) => {
        const run = fakeSpawn(0);
        const launch = wrapperAgentLaunch('bot', PROVIDER_AGENT_WRAPPER, run);

        await runCliLogout(provider, PROVIDER_AGENT_WRAPPER, '/unused', launch);
        expect(run)
            .toHaveBeenCalledWith('/usr/bin/sudo', ['-n', '-u', 'bot', '--', PROVIDER_AGENT_WRAPPER, provider, 'logout'], expect.objectContaining({
                stdio: ['ignore', 'ignore', 'ignore'],
            }));
    });

    it('rejects a timeout exit or kill signal', async () => {
        await expect(runCliLogout('cursor', '/fake', '/isolated', undefined, fakeSpawn(124)))
            .rejects.toThrow('Logout failed.');
        await expect(runCliLogout('cursor', '/fake', '/isolated', undefined, fakeSpawn(null, 'SIGKILL')))
            .rejects.toThrow('Logout failed.');
    });

    it('uses only the local provider home and rejects a failed logout', async () => {
        const run = fakeSpawn(1);

        await expect(runCliLogout('cursor', '/fake', '/isolated', undefined, run))
            .rejects
            .toThrow();
        expect(run.mock.calls[0]?.[1])
            .toEqual(['logout']);
        expect(run.mock.calls[0]?.[2].env?.HOME)
            .toBe('/isolated');
    });

    it('never sends a logout prompt to the local key-only Gemini CLI', async () => {
        const run = fakeSpawn(0);

        await expect(runCliLogout('gemini', '/fake', '/isolated', undefined, run))
            .rejects
            .toThrow();
        expect(run)
            .not.toHaveBeenCalled();
    });
});
