import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';

import type { AcpLaunch } from '../agent/AcpEngine.ts';
import { toAgyModel } from '../agent/readAgyModelCatalog.ts';
import { childPath } from '../childEnvironment.ts';
import type { CliModelList } from '../providers/CliModelList.ts';
import type { ProviderModelCatalog } from '../providers/ProviderModelCatalogs.ts';
import type { ReviewModel } from './createToolCallReviewer.ts';

interface AgyReviewModelOptions {
    launch: AcpLaunch;
    // The root-owned wrapper and its arguments, see the agy-review action in docker/cloudbot-provider.
    command: string;
    args: string[];
    // The models agy lists now. Without a list no model name is sent, and agy runs its own default.
    models?: Pick<CliModelList, 'read'> | undefined;
    timeoutMs?: number;
}

interface AgyReviewLine {
    event?: string;
    result?: { status?: string; response?: string };
}

// A review that hangs would hold the bot, so the call gives up and the owner decides.
const DEFAULT_REVIEW_TIMEOUT_MS = 60_000;
const QUICK_LEVEL = 'low';

// The owner's review choice is usually a Claude name, which agy does not list. The first listed model with a low level
// then keeps the review quick.
function chooseReviewModel(catalog: ProviderModelCatalog, model: string | undefined, effort: string | undefined): string | undefined {
    const chosen = model === undefined ? undefined : toAgyModel(catalog, model, effort);
    const quick = catalog.models.find(option => option.efforts.includes(QUICK_LEVEL));

    return chosen ?? (quick === undefined ? undefined : toAgyModel(catalog, quick.id, QUICK_LEVEL));
}

function readResponse(line: string): string | undefined {
    let parsed: AgyReviewLine;

    try {
        parsed = JSON.parse(line) as AgyReviewLine;
    } catch {
        return undefined;
    }

    if (parsed.event !== 'result') {
        return undefined;
    }

    const response = parsed.result?.response ?? '';

    return response.trim() === '' ? '' : response;
}

// Runs one agy turn for each review when Claude is not signed in. The wrapper gives the hook no review address, so
// every tool is refused and the model can only answer in text. A subscription is not billed per call, so no cost is reported.
function createAgyReviewModel(options: AgyReviewModelOptions): ReviewModel {
    const timeoutMs = options.timeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS;

    const runReview = (prompt: string, signal: AbortSignal | undefined, agyModel: string | undefined): Promise<string> => new Promise((resolve, reject) => {
        const child = options.launch.spawnFunction(options.command, options.args, {
            cwd: tmpdir(),
            env: { PATH: childPath(), ...(agyModel === undefined ? {} : { CLOUDBOT_AGY_MODEL: agyModel }) },
            stdio: ['pipe', 'pipe', 'ignore'],
            shell: false,
            windowsHide: true,
            detached: true,
        });
        const state = { answer: undefined as string | undefined };
        const stop = (): void => {
            options.launch.signalProcess(child, 'KILL');
        };
        const timer = setTimeout(stop, timeoutMs);

        signal?.addEventListener('abort', stop, { once: true });
        child.on('error', () => undefined);
        child.stdin?.on('error', () => undefined);

        if (child.stdout === null) {
            clearTimeout(timer);
            stop();
            reject(new Error('The review model could not start.'));

            return;
        }

        const lines = createInterface({ input: child.stdout });

        lines.on('line', (line) => {
            const response = readResponse(line);

            if (response !== undefined && state.answer === undefined) {
                state.answer = response;
                stop();
            }
        });
        lines.on('close', () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', stop);

            if (state.answer === undefined || state.answer === '') {
                reject(new Error('The review model did not answer.'));

                return;
            }

            resolve(state.answer);
        });

        const message = { event: 'user', message: { content: [{ type: 'text', text: prompt }] } };

        child.stdin?.end(`${JSON.stringify(message)}\n`);
    });

    return async (prompt, signal, model, effort) => {
        const catalog = await options.models?.read();
        const agyModel = catalog === undefined ? undefined : chooseReviewModel(catalog, model, effort);

        signal?.throwIfAborted();

        return runReview(prompt, signal, agyModel);
    };
}

export { createAgyReviewModel };
export type { AgyReviewModelOptions };
