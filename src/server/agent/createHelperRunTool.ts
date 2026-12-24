import { randomUUID } from 'node:crypto';

import { z } from 'zod/v4';

import type { AgentRunner, TurnRequest } from './AgentRunner.ts';
import type { HelperKind } from './buildHelperAgents.ts';
import { tool } from './cloudbotTool.ts';
import type { CloudbotTool } from './createProfileToolServer.ts';
import { PROFILE_SERVER_NAME } from './createProfileToolServer.ts';

interface HelperRunResult {
    [key: string]: unknown;
    content: { type: 'text'; text: string }[];
    isError?: boolean;
}

interface HelperStartDetails {
    id?: string | undefined;
    model?: string | undefined;
    effort?: string | undefined;
    // Stops only this helper run without stopping the main turn.
    stop: () => void;
}

interface HelperProgressUpdate {
    model?: string | undefined;
    contextTokens?: number | undefined;
}

interface HelperTurnObserver {
    // Called when a helper starts, with its task and optional live details. What it returns is called when the helper ends.
    onStart: (helper: HelperKind, task: string, details?: HelperStartDetails) => () => void;
    // Every event of the helper shows the main turn is alive, since it waits for the tool.
    onActivity: () => void;
    onCost: (costUsd: number) => void;
    // Called when the helper learns its real model or context token count.
    onUpdate?: ((helper: HelperKind, update: HelperProgressUpdate, runId?: string) => void) | undefined;
}

interface HelperPlan {
    kind: HelperKind;
    request: Omit<TurnRequest, 'prompt'>;
}

const HELPER_RUN_TOOL_NAME = 'helper_run';
const HELPER_RUN_TOOL_FULL_NAME = `mcp__${PROFILE_SERVER_NAME}__${HELPER_RUN_TOOL_NAME}`;

// Runs one helper turn with its own session and tools. Its tool calls go through the same review as the main turn's.
async function runHelperTurn(
    runner: AgentRunner,
    request: TurnRequest,
    observer: HelperTurnObserver,
    onProgress?: (update: HelperProgressUpdate) => void,
): Promise<HelperRunResult> {
    const texts: string[] = [];
    const errors: string[] = [];

    // The events are an async iterator, so `for await` is the only loop form that fits.
    for await (const event of runner.runTurn(request)) {
        observer.onActivity();

        if ((event.type === 'session' || event.type === 'runtime') && event.model !== undefined) {
            onProgress?.({ model: event.model });
        }

        if (event.type === 'text') {
            texts.push(event.text);
        }

        if (event.type === 'turn_error') {
            errors.push(event.message);
        }

        if (event.type === 'turn_finished') {
            if (event.contextTokens !== undefined) {
                onProgress?.({ contextTokens: event.contextTokens });
            }

            if (event.costUsd !== undefined) {
                observer.onCost(event.costUsd);
            }
        }
    }

    if (errors.length > 0) {
        return { content: [{ type: 'text', text: errors.join('\n') }], isError: true };
    }

    return { content: [{ type: 'text', text: texts.join('\n') || 'The helper finished without a report.' }] };
}

// For a helper the CLI of the main turn cannot start, such as one on another provider.
function createHelperRunTool(plans: HelperPlan[], runner: AgentRunner, observer: HelperTurnObserver): CloudbotTool {
    const kinds = plans.map(plan => plan.kind);

    return tool(
        HELPER_RUN_TOOL_NAME,
        'Hand one piece of work to a helper on the provider the owner chose for it, and get its report. Describe the whole task, since the helper knows nothing else of this conversation.',
        {
            helper: z.enum(kinds as [HelperKind, ...HelperKind[]]),
            task: z.string()
                .min(1),
        },
        async ({ helper, task }): Promise<HelperRunResult> => {
            const plan = plans.find(candidate => candidate.kind === helper);

            if (plan === undefined) {
                return { content: [{ type: 'text', text: 'There is no such helper.' }], isError: true };
            }

            const helperAbort = new AbortController();
            const ownerStop = { isStopped: false };
            const parentSignal = plan.request.abortSignal;
            const forwardAbort = (): void => {
                helperAbort.abort();
            };

            if (parentSignal.aborted) {
                helperAbort.abort();
            } else {
                parentSignal.addEventListener('abort', forwardAbort, { once: true });
            }

            const runId = randomUUID();
            const model = typeof plan.request.model === 'string' ? plan.request.model : undefined;
            const effort = typeof plan.request.effort === 'string' ? plan.request.effort : undefined;
            const reportEnd = observer.onStart(helper, task, {
                id: runId,
                ...(model === undefined ? {} : { model }),
                ...(effort === undefined ? {} : { effort }),
                stop: () => {
                    ownerStop.isStopped = true;
                    helperAbort.abort();
                },
            });

            try {
                const result = await runHelperTurn(
                    runner,
                    { ...plan.request, abortSignal: helperAbort.signal, prompt: task },
                    observer,
                    (update) => {
                        observer.onUpdate?.(helper, update, runId);
                    },
                );

                if (ownerStop.isStopped && !parentSignal.aborted) {
                    return {
                        content: [{ type: 'text', text: `The owner stopped the ${helper} helper ("${task}"). Do not start it again unless the owner asks.` }],
                        isError: true,
                    };
                }

                return result;
            } finally {
                parentSignal.removeEventListener('abort', forwardAbort);
                reportEnd();
            }
        },
    );
}

export { HELPER_RUN_TOOL_FULL_NAME, createHelperRunTool, runHelperTurn };
export type { HelperPlan, HelperProgressUpdate, HelperStartDetails, HelperTurnObserver };
