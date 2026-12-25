import { spawn } from 'node:child_process';

import type { AcpLaunch } from '../agent/AcpEngine.ts';
import type { SpawnFunction } from '../agent/ClaudeCliEngine.ts';
import { childPath } from '../childEnvironment.ts';
import type { AcpProviderId } from './acpProviders.ts';

async function runCliLogout(provider: AcpProviderId, command: string, home: string, launch?: AcpLaunch, localSpawn: SpawnFunction = spawn): Promise<void> {
    if (provider !== 'cursor' && provider !== 'grok' && !(provider === 'gemini' && launch !== undefined)) {
        throw new Error('No CLI logout available.');
    }

    const run = launch?.spawnFunction ?? localSpawn;
    const args = launch === undefined ? ['logout'] : [provider, 'logout'];
    const child = run(command, args, {
        env: { PATH: childPath(), HOME: home },
        cwd: launch === undefined ? home : '/tmp',
        stdio: ['ignore', 'ignore', 'ignore'],
        timeout: 30_000,
        killSignal: 'SIGKILL',
    });

    await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code) => {
            if (code === 0) {
                resolve();
            } else {
                reject(new Error('Logout failed.'));
            }
        });
    });
}

export { runCliLogout };
