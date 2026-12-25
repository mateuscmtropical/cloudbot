import { spawn } from 'node:child_process';

import type { AcpLaunch } from '../agent/AcpEngine.ts';
import type { SpawnFunction } from '../agent/ClaudeCliEngine.ts';
import { childPath } from '../childEnvironment.ts';
import type { AcpProviderId } from './acpProviders.ts';

// Copilot stays in its terminal after /logout. Give it time to finish and close the terminal.
// Both a clean exit and a closed terminal still need a fresh signed-out status from the caller.
async function runCliLogout(provider: AcpProviderId, command: string, home: string, launch?: AcpLaunch, localSpawn: SpawnFunction = spawn): Promise<void> {
    if (provider !== 'copilot' && provider !== 'cursor' && provider !== 'grok' && !(provider === 'gemini' && launch !== undefined)) {
        throw new Error('No CLI logout available.');
    }

    const terminal = provider === 'copilot';
    const localTerminal = terminal && launch === undefined;
    const run = launch?.spawnFunction ?? localSpawn;
    const args = launch !== undefined
        ? [provider, 'logout']
        : localTerminal
            ? ['-k', '3', '12', '/usr/bin/script', '-qefc', 'exec "$CLOUDBOT_COPILOT_PATH" -i /logout', '/dev/null']
            : ['logout'];
    const child = run(localTerminal ? '/usr/bin/timeout' : command, args, {
        env: { PATH: childPath(), HOME: home, ...(localTerminal ? { CLOUDBOT_COPILOT_PATH: command } : {}) },
        cwd: launch === undefined ? home : '/tmp',
        stdio: [terminal ? 'pipe' : 'ignore', 'ignore', 'ignore'],
        timeout: 30_000,
        killSignal: 'SIGKILL',
    });

    await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code) => {
            if (code === 0 || (terminal && code === 124)) {
                resolve();
            } else {
                reject(new Error('Logout failed.'));
            }
        });
    });
}

export { runCliLogout };
