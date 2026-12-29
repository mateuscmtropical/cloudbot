import { tool } from '../agent/cloudbotTool.ts';
import { z } from 'zod/v4';

import type { CloudbotTool } from '../agent/createProfileToolServer.ts';
import { PROFILE_SERVER_NAME } from '../agent/createProfileToolServer.ts';
import type { WorkChange, WorkSettings } from '../providers/WorkSettings.ts';
import { isProviderAccountId } from '../providers/providerAccounts.ts';
import type { RoutineStore, RoutineWork } from '../store/RoutineStore.ts';
import { MAX_INTERVAL_MINUTES, MIN_INTERVAL_MINUTES, parseSchedule } from './schedule.ts';

interface RoutineToolResult {
    [key: string]: unknown;
    content: { type: 'text'; text: string }[];
    isError?: boolean;
}

const ROUTINE_CREATE_TOOL_NAME = 'routine_create';
const ROUTINE_LIST_TOOL_NAME = 'routine_list';
const ROUTINE_DELETE_TOOL_NAME = 'routine_delete';
const ROUTINE_SET_ENABLED_TOOL_NAME = 'routine_set_enabled';
const ROUTINE_SET_WORK_TOOL_NAME = 'routine_set_work';
const ROUTINE_CREATE_TOOL_FULL_NAME = `mcp__${PROFILE_SERVER_NAME}__${ROUTINE_CREATE_TOOL_NAME}`;
const ROUTINE_LIST_TOOL_FULL_NAME = `mcp__${PROFILE_SERVER_NAME}__${ROUTINE_LIST_TOOL_NAME}`;
const ROUTINE_DELETE_TOOL_FULL_NAME = `mcp__${PROFILE_SERVER_NAME}__${ROUTINE_DELETE_TOOL_NAME}`;
const ROUTINE_SET_ENABLED_TOOL_FULL_NAME = `mcp__${PROFILE_SERVER_NAME}__${ROUTINE_SET_ENABLED_TOOL_NAME}`;
const ROUTINE_SET_WORK_TOOL_FULL_NAME = `mcp__${PROFILE_SERVER_NAME}__${ROUTINE_SET_WORK_TOOL_NAME}`;
const ROUTINE_TOOL_FULL_NAMES = [
    ROUTINE_CREATE_TOOL_FULL_NAME,
    ROUTINE_LIST_TOOL_FULL_NAME,
    ROUTINE_DELETE_TOOL_FULL_NAME,
    ROUTINE_SET_ENABLED_TOOL_FULL_NAME,
    ROUTINE_SET_WORK_TOOL_FULL_NAME,
];

const MAX_ROUTINES_PER_BOT = 20;
const MAX_NAME_LENGTH = 60;
const MAX_PROMPT_LENGTH = 2000;

const CREATE_DESCRIPTION = `Create a routine: a prompt that is sent to you on a schedule, as a chat message. Use it when the owner asks for something to repeat, or for something to happen once later, such as a reminder in two hours. The schedule is one of: {kind:"once", at} with at a future UTC time like "2026-01-31T18:30:00Z", {kind:"interval", everyMinutes} (${String(MIN_INTERVAL_MINUTES)} to ${String(MAX_INTERVAL_MINUTES)}), {kind:"daily", hour, minute} or {kind:"weekly", weekday, hour, minute} with weekday 0 for Sunday to 6 for Saturday. Hours and minutes are UTC. A once routine runs one time and then turns itself off. Write the prompt so you can do the task without the current chat. Set isQuiet true for a check-in that should message the owner only when something needs them. A quiet run that finds nothing leaves no trace in the chat, and it runs on a small model unless the owner picked one for routines. Leave isQuiet off for a brief or anything the owner wants to read every time. Set provider, model and effort only when the owner asks for a provider for this routine. Leave them out to use the routines choice of the owner.`;
const LIST_DESCRIPTION = 'List your routines with their ids, schedules, next run times (UTC) and, for a routine with its own provider, that provider and model.';
const DELETE_DESCRIPTION = 'Delete one of your routines by id.';
const SET_ENABLED_DESCRIPTION = 'Turn one of your routines on or off by id. A routine that is off does not run.';
const SET_WORK_DESCRIPTION = 'Choose the provider, model and effort one of your routines runs on, by id. The provider must be connected. A null provider makes the routine follow the routines choice again, and clears its model and effort. A null model or effort uses the provider default.';

const CREATE_SHAPE = {
    name: z.string()
        .trim()
        .min(1)
        .max(MAX_NAME_LENGTH),
    prompt: z.string()
        .trim()
        .min(1)
        .max(MAX_PROMPT_LENGTH),
    isQuiet: z.boolean()
        .optional(),
    // Strict, so a wrong key such as hours is refused by name before the review.
    schedule: z.strictObject({
        kind: z.enum(['once', 'interval', 'daily', 'weekly']),
        at: z.string()
            .optional(),
        everyMinutes: z.number()
            .optional(),
        weekday: z.number()
            .optional(),
        hour: z.number()
            .optional(),
        minute: z.number()
            .optional(),
    }),
    provider: z.string()
        .refine(isProviderAccountId, 'Choose a valid provider account id.')
        .nullable()
        .optional(),
    model: z.string()
        .nullable()
        .optional(),
    effort: z.string()
        .nullable()
        .optional(),
};
const LIST_SHAPE = {};
const ID_SHAPE = { id: z.string() };
const SET_ENABLED_SHAPE = { id: z.string(), isEnabled: z.boolean() };
const SET_WORK_SHAPE = {
    id: z.string(),
    provider: z.string()
        .refine(isProviderAccountId, 'Choose a valid provider account id.')
        .nullable(),
    model: z.string()
        .nullable()
        .optional(),
    effort: z.string()
        .nullable()
        .optional(),
};

type CheckWorkChoice = WorkSettings['checkChoice'];

function textResult(text: string, isError = false): RoutineToolResult {
    const content = { type: 'text' as const, text };

    return isError ? { content: [content], isError: true } : { content: [content] };
}

function formatTime(timeMs: number): string {
    return new Date(timeMs)
        .toISOString();
}

// Such as "gemini with model flash, effort low". Only used for a routine with a provider.
function describeWork(work: RoutineWork): string {
    const modelText = work.model === null ? '' : ` with model ${work.model}`;
    const effortText = work.effort === null ? '' : `, effort ${work.effort}`;

    return `${String(work.provider)}${modelText}${effortText}`;
}

// A routine with no provider follows the routines choice, so only a provider is checked.
async function checkWork(checkWorkChoice: CheckWorkChoice, botId: string, work: WorkChange): Promise<string | undefined> {
    if (work.provider === null) {
        return undefined;
    }

    return checkWorkChoice(botId, work);
}

// The tool takes a once time as text, and the stored schedule keeps it in milliseconds.
function readScheduleInput(input: { kind: string; at?: string | undefined }): unknown {
    if (input.kind !== 'once') {
        return input;
    }

    const atMs = Date.parse(input.at ?? '');

    return { kind: 'once', at: atMs };
}

function createRoutineTools(store: RoutineStore, botId: string, checkWorkChoice: CheckWorkChoice, now: () => number = Date.now): CloudbotTool[] {
    const createTool = tool(
        ROUTINE_CREATE_TOOL_NAME,
        CREATE_DESCRIPTION,
        CREATE_SHAPE,
        async (args): Promise<RoutineToolResult> => {
            const scheduleInput = readScheduleInput(args.schedule);
            const schedule = parseSchedule(scheduleInput);

            if (schedule === undefined) {
                return textResult(`The schedule is not valid. A once time is a UTC date and time like 2026-01-31T18:30:00Z. An interval is ${String(MIN_INTERVAL_MINUTES)} to ${String(MAX_INTERVAL_MINUTES)} minutes. Hours are 0 to 23, minutes 0 to 59 and weekdays 0 to 6.`, true);
            }

            if (schedule.kind === 'once' && schedule.at <= now()) {
                return textResult(`The time ${formatTime(schedule.at)} UTC has passed. Pick a time in the future.`, true);
            }

            const work = { provider: args.provider ?? null, model: args.model ?? null, effort: args.effort ?? null };
            const workProblem = await checkWork(checkWorkChoice, botId, work);

            if (workProblem !== undefined) {
                return textResult(workProblem, true);
            }

            const routine = await store.addWithLimit(botId, { name: args.name, prompt: args.prompt, schedule, isQuiet: args.isQuiet === true, ...work }, MAX_ROUTINES_PER_BOT);

            if (routine === undefined) {
                return textResult(`You can have at most ${String(MAX_ROUTINES_PER_BOT)} routines. Delete one first.`, true);
            }

            return textResult(`Routine created with id ${routine.id}. The first run is at ${formatTime(routine.nextRunAt)} UTC.`);
        },
    );
    const listTool = tool(
        ROUTINE_LIST_TOOL_NAME,
        LIST_DESCRIPTION,
        LIST_SHAPE,
        async (): Promise<RoutineToolResult> => {
            const routines = await store.list(botId);

            if (routines.length === 0) {
                return textResult('You have no routines.');
            }

            const lines = routines.map((routine) => {
                const state = routine.isEnabled ? `next run ${formatTime(routine.nextRunAt)} UTC` : 'off';
                const shownSchedule = routine.schedule.kind === 'once' ? { kind: 'once', at: formatTime(routine.schedule.at) } : routine.schedule;
                const scheduleText = JSON.stringify(shownSchedule);

                const kindText = routine.isQuiet ? ' (quiet check-in)' : '';
                const workText = routine.provider === null ? '' : `, runs on ${describeWork(routine)}`;

                return `- ${routine.id}: "${routine.name}"${kindText} ${scheduleText}${workText}, ${state}`;
            });

            const listText = lines.join('\n');

            return textResult(listText);
        },
    );
    const deleteTool = tool(
        ROUTINE_DELETE_TOOL_NAME,
        DELETE_DESCRIPTION,
        ID_SHAPE,
        async (args): Promise<RoutineToolResult> => {
            const isRemoved = await store.remove(botId, args.id);

            return isRemoved ? textResult('The routine is deleted.') : textResult('You have no routine with this id.', true);
        },
    );
    const setEnabledTool = tool(
        ROUTINE_SET_ENABLED_TOOL_NAME,
        SET_ENABLED_DESCRIPTION,
        SET_ENABLED_SHAPE,
        async (args): Promise<RoutineToolResult> => {
            const isChanged = await store.setEnabled(botId, args.id, args.isEnabled);

            if (!isChanged) {
                return textResult('You have no routine with this id.', true);
            }

            return textResult(args.isEnabled ? 'The routine is on.' : 'The routine is off.');
        },
    );
    const setWorkTool = tool(
        ROUTINE_SET_WORK_TOOL_NAME,
        SET_WORK_DESCRIPTION,
        SET_WORK_SHAPE,
        async (args): Promise<RoutineToolResult> => {
            const work = { provider: args.provider, model: args.model ?? null, effort: args.effort ?? null };
            const workProblem = await checkWork(checkWorkChoice, botId, work);

            if (workProblem !== undefined) {
                return textResult(workProblem, true);
            }

            const savedRoutine = await store.setWork(botId, args.id, work);

            if (savedRoutine === undefined) {
                return textResult('You have no routine with this id.', true);
            }

            if (work.provider === null) {
                return textResult('The routine follows the routines choice again.');
            }

            return textResult(`The routine runs on ${describeWork(work)}.`);
        },
    );

    return [createTool, listTool, deleteTool, setEnabledTool, setWorkTool] as CloudbotTool[];
}

export {
    MAX_ROUTINES_PER_BOT,
    ROUTINE_LIST_TOOL_FULL_NAME,
    ROUTINE_SET_WORK_TOOL_FULL_NAME,
    ROUTINE_TOOL_FULL_NAMES,
    createRoutineTools,
};
export type { RoutineToolResult };
