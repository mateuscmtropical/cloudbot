import { spawn } from 'node:child_process';

import type { SpawnFunction } from '../agent/ClaudeCliEngine.ts';
import { PROVIDER_AGENT_WRAPPER, wrapperAgentLaunch } from '../agent/codexAgentLaunch.ts';
import { childPath } from '../childEnvironment.ts';

// The providers whose own CLI calls a usage endpoint with its saved sign-in, see docker/provider-usage.js. Gemini runs
// agy's own `/usage` command, which prints JSON.
type UsageBodyProvider = 'copilot' | 'gemini' | 'kimi';

interface ProviderUsageBodyOptions {
    // Runs the wrapper as this user, who holds the sign-in. The server never reads that sign-in.
    agentUser: string;
    // Optional additional account slug, forwarded via CLOUDBOT_PROVIDER_ACCOUNT to docker/cloudbot-provider.
    accountSlug?: string | undefined;
    // Tests inject a fake here. Production spawns the wrapper.
    spawnFunction?: SpawnFunction | undefined;
    timeoutMs?: number | undefined;
}

// The wrapper actions that print an answer and end.
type ProviderReadAction = 'usage' | 'models' | 'commands';

const BODY_TIMEOUT_MS = 20_000;
const BODY_MAX_LENGTH = 262_144;

// Runs one read-only action of `cloudbot-provider` as the agent user and returns what it prints. It fails when the sign-in
// is missing or stale or the call fails.
function runProviderAction(provider: UsageBodyProvider, action: ProviderReadAction, options: ProviderUsageBodyOptions): Promise<string> {
    const launch = wrapperAgentLaunch(options.agentUser, PROVIDER_AGENT_WRAPPER, options.spawnFunction ?? spawn);
    const environment: Record<string, string> = {
        PATH: childPath(),
        ...(options.accountSlug === undefined ? {} : { CLOUDBOT_PROVIDER_ACCOUNT: options.accountSlug }),
    };
    const child = launch.spawnFunction(PROVIDER_AGENT_WRAPPER, [provider, action], { stdio: ['ignore', 'pipe', 'ignore'], env: environment });

    return new Promise((resolve, reject) => {
        let output = '';
        const timer = setTimeout(() => {
            launch.signalProcess(child, 'KILL');
            reject(new Error(`The ${action} call took too long.`));
        }, options.timeoutMs ?? BODY_TIMEOUT_MS);

        child.stdout?.on('data', (chunk: Buffer) => {
            output = output.length < BODY_MAX_LENGTH ? `${output}${chunk.toString('utf8')}` : output;
        });
        child.once('error', () => {
            clearTimeout(timer);
            reject(new Error(`The ${action} call could not start.`));
        });
        child.once('close', (code) => {
            clearTimeout(timer);

            if (code !== 0) {
                reject(new Error(`The ${action} call gave no ${action}.`));

                return;
            }

            resolve(output);
        });
    });
}

// The JSON body the CLI's own usage call got. It also fails when the answer is not JSON. The caller shows "not available".
async function getProviderUsageBody(provider: UsageBodyProvider, options: ProviderUsageBodyOptions): Promise<unknown> {
    const output = await runProviderAction(provider, 'usage', options);

    try {
        return JSON.parse(output) as unknown;
    } catch {
        throw new Error('The usage call gave no usage.');
    }
}

export { getProviderUsageBody, runProviderAction };
export type { UsageBodyProvider };
