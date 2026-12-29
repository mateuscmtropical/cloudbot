import { tool } from '../agent/cloudbotTool.ts';
import { z } from 'zod/v4';

import type { CloudbotTool } from '../agent/createProfileToolServer.ts';
import { PROFILE_SERVER_NAME } from '../agent/createProfileToolServer.ts';
import { MAX_ACCOUNT_LABEL_LENGTH } from '../../shared/connectedApps.ts';
import type { ConnectedAppSummary } from '../../shared/connectedApps.ts';
import type { ToolCall } from '../agent/AgentRunner.ts';
import { AI_MEMORY_SERVER_NAME } from '../../shared/aiMemory.ts';
import { ShareFileError, readWorkspaceFile } from '../files/shareFile.ts';
import { AppUseError, NAME_PATTERN } from './ConnectedApps.ts';
import type { ConnectOutcome, ConnectedApps } from './ConnectedApps.ts';
import type { AppServerTool } from './useAppServer.ts';

interface TextContent {
    type: 'text';
    text: string;
}

interface AppToolResult {
    [key: string]: unknown;
    content: TextContent[];
    isError?: boolean;
}

interface AppFileAttachment {
    argument: string;
    path: string;
}

// The arguments with the files read so far, and how many bytes those files hold.
interface ResolvedArguments {
    values: Record<string, unknown>;
    totalBytes: number;
}

type AppToolOperations = Pick<ConnectedApps, 'callTool' | 'connect' | 'list' | 'listTools' | 'remove'>;

const CONNECT_TOOL_NAME = 'app_connect';
const LIST_TOOL_NAME = 'app_list';
const REMOVE_TOOL_NAME = 'app_remove';
const TOOLS_TOOL_NAME = 'app_tools';
const CALL_TOOL_NAME = 'app_call';
const APP_TOOL_FULL_NAMES = [CONNECT_TOOL_NAME, LIST_TOOL_NAME, REMOVE_TOOL_NAME, TOOLS_TOOL_NAME, CALL_TOOL_NAME]
    .map(name => `mcp__${PROFILE_SERVER_NAME}__${name}`);
const MAX_NAME_LENGTH = 31;
const MAX_URL_LENGTH = 2048;
const MAX_SECRET_NAME_LENGTH = 32;

const CONNECT_DESCRIPTION = 'Connect a remote MCP server by its http or https address, so its tools become available to you. The owner must approve this first. Give a short NAME in lowercase letters. If the server needs a token, ask for it first with request_secret, on the server\'s site, and then pass that secret name as tokenSecret. You never see the token.';
const LIST_DESCRIPTION = 'List the remote MCP servers the owner connected, with their ids, status and tool count.';
const REMOVE_DESCRIPTION = 'Remove a connected remote MCP server by id. Its tools stop being available, and its token is deleted from the vault.';
const TOOLS_DESCRIPTION = 'Show what a connected app can do now, by its name from app_list. Without a tool name it lists every tool. With one it gives the full description and the argument schema of that tool, which you need before app_call.';
const CALL_DESCRIPTION = 'Run one tool of a connected app. It works at once, also for an app the owner connected a moment ago. Read the arguments with app_tools first. The call gets the same review as any tool of that app. To send a workspace file as base64, pass files as [{ argument, path }], such as argument "base64Content" for Google Drive create_file, or a dotted path for a nested field. Never type base64 yourself.';
const MAX_TOOL_NAME_LENGTH = 128;
const MAX_LISTED_DESCRIPTION_LENGTH = 200;
const MAX_FILE_ARGUMENTS = 10;
const BYTES_PER_MEGABYTE = 1024 * 1024;
const MAX_CALL_FILES_BYTES = 25 * BYTES_PER_MEGABYTE;
const FORBIDDEN_PATH_PARTS = new Set(['__proto__', 'constructor', 'prototype']);
const ARRAY_INDEX_PATTERN = /^(0|[1-9]\d*)$/;

const CONNECT_SHAPE = {
    name: z.string()
        .trim()
        .min(1)
        .max(MAX_NAME_LENGTH),
    url: z.string()
        .trim()
        .min(1)
        .max(MAX_URL_LENGTH),
    tokenSecret: z.string()
        .trim()
        .min(1)
        .max(MAX_SECRET_NAME_LENGTH)
        .optional(),
    catalogName: z.string()
        .trim()
        .min(1)
        .max(MAX_NAME_LENGTH)
        .optional(),
    accountLabel: z.string()
        .trim()
        .min(1)
        .max(MAX_ACCOUNT_LABEL_LENGTH)
        .optional(),
};
const LIST_SHAPE = {};
const REMOVE_SHAPE = {
    id: z.string()
        .min(1),
};
const APP_NAME_SHAPE = z.string()
    .regex(NAME_PATTERN);
// The name goes into the text the review reads, so it cannot hold spaces or new lines. MCP allows only these characters.
const TOOL_NAME_PATTERN = /^[\w./-]+$/;
const TOOL_NAME_SHAPE = z.string()
    .regex(TOOL_NAME_PATTERN)
    .max(MAX_TOOL_NAME_LENGTH);
const TOOLS_SHAPE = { app: APP_NAME_SHAPE, tool: TOOL_NAME_SHAPE.optional() };
const ARGUMENT_NAME_SHAPE = z.string();
const ARGUMENT_SHAPE = z.unknown();
const ARGUMENTS_SHAPE = z.record(ARGUMENT_NAME_SHAPE, ARGUMENT_SHAPE);
const FILE_ARGUMENT_SHAPE = z.object({
    argument: z.string()
        .min(1),
    path: z.string()
        .min(1),
});
const CALL_SHAPE = {
    app: APP_NAME_SHAPE,
    tool: TOOL_NAME_SHAPE,
    arguments: ARGUMENTS_SHAPE.optional(),
    files: z.array(FILE_ARGUMENT_SHAPE)
        .max(MAX_FILE_ARGUMENTS)
        .optional(),
};
const callSchema = z.object(CALL_SHAPE);
const CALL_TOOL_FULL_NAME = `mcp__${PROFILE_SERVER_NAME}__${CALL_TOOL_NAME}`;
const RESERVED_APP_NAMES = [PROFILE_SERVER_NAME, AI_MEMORY_SERVER_NAME];

function parseArgumentPath(argumentPath: string): string[] | null {
    if (argumentPath === '') {
        return null;
    }

    const parts = argumentPath.split('.');

    if (parts.some(part => part === '' || FORBIDDEN_PATH_PARTS.has(part))) {
        return null;
    }

    return parts;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Copies only along the dotted path so the caller's input object is never mutated.
function setAtPath(current: unknown, parts: readonly string[], depth: number, value: string, fullPath: string): unknown {
    const part = parts[depth];

    if (part === undefined) {
        return value;
    }

    const isLeaf = depth === parts.length - 1;

    if (Array.isArray(current)) {
        const items = current as unknown[];

        if (!ARRAY_INDEX_PATTERN.test(part)) {
            throw new AppUseError(`The parent of argument "${fullPath}" does not exist.`);
        }

        const index = Number(part);

        if (isLeaf) {
            if (index < items.length) {
                throw new AppUseError(`Argument "${fullPath}" is already set.`);
            }

            if (index > items.length) {
                throw new AppUseError(`The parent of argument "${fullPath}" does not exist.`);
            }

            return [...items, value];
        }

        if (index >= items.length) {
            throw new AppUseError(`The parent of argument "${fullPath}" does not exist.`);
        }

        const nextValue = setAtPath(items[index], parts, depth + 1, value, fullPath);
        const copy = [...items];

        copy[index] = nextValue;

        return copy;
    }

    if (!isPlainRecord(current)) {
        throw new AppUseError(`The parent of argument "${fullPath}" does not exist.`);
    }

    if (isLeaf) {
        if (Object.hasOwn(current, part)) {
            throw new AppUseError(`Argument "${fullPath}" is already set.`);
        }

        return { ...current, [part]: value };
    }

    if (!Object.hasOwn(current, part)) {
        throw new AppUseError(`The parent of argument "${fullPath}" does not exist.`);
    }

    const nextValue = setAtPath(current[part], parts, depth + 1, value, fullPath);

    return { ...current, [part]: nextValue };
}

async function attachWorkspaceFiles(
    baseArguments: Record<string, unknown>,
    files: readonly AppFileAttachment[],
    workspaceDir: string,
): Promise<Record<string, unknown>> {
    if (files.length > MAX_FILE_ARGUMENTS) {
        throw new AppUseError(`At most ${String(MAX_FILE_ARGUMENTS)} files can be attached to one call.`);
    }

    const parsedFiles = files.map((file) => {
        const parts = parseArgumentPath(file.argument);

        if (parts === null) {
            throw new AppUseError(`Argument "${file.argument}" is not allowed.`);
        }

        return { file, parts };
    });

    // Every target is checked before a file is read, so a wrong argument fails at once.
    parsedFiles.reduce<unknown>((preview, { file, parts }) => setAtPath(preview, parts, 0, '', file.argument), baseArguments);

    const start: Promise<ResolvedArguments> = Promise.resolve({ values: baseArguments, totalBytes: 0 });
    const resolved = await parsedFiles.reduce(async (previous, { file, parts }) => {
        const { values, totalBytes } = await previous;
        const bytes = await readWorkspaceFile({ workspaceDir, requestedPath: file.path, maxBytes: MAX_CALL_FILES_BYTES - totalBytes });
        const encoded = bytes.toString('base64');

        return { values: setAtPath(values, parts, 0, encoded, file.argument) as Record<string, unknown>, totalBytes: totalBytes + bytes.length };
    }, start);

    return resolved.values;
}

// The review of app_call judges the call of the app inside it, under the name the app's own tool has. So the cards, the
// rules and the audit log are the same on every provider. Undefined for any other call, null for one that cannot run.
function readAppCall(call: ToolCall): ToolCall | null | undefined {
    if (call.toolName !== CALL_TOOL_FULL_NAME) {
        return undefined;
    }

    const parsed = callSchema.safeParse(call.input);

    // The names of CloudBot's own servers have tools that run with no review, so an app call never takes one.
    if (
        !parsed.success
        || RESERVED_APP_NAMES.includes(parsed.data.app)
        || (parsed.data.files?.some(file => parseArgumentPath(file.argument) === null) ?? false)
    ) {
        return null;
    }

    const baseArguments = parsed.data.arguments ?? {};
    const { files } = parsed.data;
    const input = files !== undefined && files.length > 0
        ? { ...baseArguments, files: files.map(({ argument, path }) => ({ argument, path })) }
        : baseArguments;

    return { ...call, toolName: `mcp__${parsed.data.app}__${parsed.data.tool}`, input };
}

// A blocked name can be a whole app or one tool. Claude writes other characters of a tool name as an underscore.
function isAppCallBlocked(toolName: string, blockedNames: string[]): boolean {
    const [, app = ''] = toolName.split('__');
    const names = [toolName, toolName.replace(/[^\w-]/g, '_'), `mcp__${app}`, `mcp__${app}__*`];

    return names.some(name => blockedNames.includes(name));
}

function describeListedTool(tool: AppServerTool): string {
    const oneLine = tool.description.replace(/\s+/g, ' ');

    return `- ${tool.name}: ${oneLine.slice(0, MAX_LISTED_DESCRIPTION_LENGTH)}`;
}

function appUseProblem(error: unknown): AppToolResult {
    if (error instanceof AppUseError || error instanceof ShareFileError) {
        return textResult(error.message, true);
    }

    return textResult('The app could not be used.', true);
}

function textResult(text: string, isError = false): AppToolResult {
    const content = { type: 'text' as const, text };

    return isError ? { content: [content], isError: true } : { content: [content] };
}

// The reply to the bot for each outcome. It says what to do next, and never repeats a token.
function describeOutcome(outcome: ConnectOutcome): AppToolResult {
    if (outcome.outcome === 'connected') {
        const accountText = outcome.accountLabel === undefined ? '' : ` (account: ${outcome.accountLabel})`;

        return textResult(`Connected ${outcome.name}${accountText}. It has ${String(outcome.toolCount)} tools, ready now. See them with app_tools and run them with app_call.`);
    }

    if (outcome.outcome === 'needs_token') {
        return textResult(`${outcome.name} needs a token. Ask the owner for it with request_secret, for the site ${outcome.origin}, then call app_connect again with tokenSecret set to that secret name.`);
    }

    return textResult(outcome.problem, true);
}

function describeSummary(app: ConnectedAppSummary): string {
    const problemText = app.problem === undefined ? '' : `, ${app.problem}`;
    const metaParts: string[] = [];

    if (app.accountLabel !== undefined) {
        metaParts.push(`account: ${app.accountLabel}`);
    }

    if (app.catalogName !== undefined && app.catalogName !== app.name) {
        metaParts.push(`app: ${app.catalogName}`);
    }

    const metaText = metaParts.length === 0 ? '' : ` (${metaParts.join(', ')})`;

    return `- ${app.id}: ${app.name}${metaText}, ${app.url}, ${app.status}, ${String(app.toolCount)} tools${problemText}`;
}

function createAppTools(operations: AppToolOperations, botId: string, workspaceDir: string): CloudbotTool[] {
    const connectTool = tool(
        CONNECT_TOOL_NAME,
        CONNECT_DESCRIPTION,
        CONNECT_SHAPE,
        async (args): Promise<AppToolResult> => {
            const outcome = await operations.connect(botId, {
                name: args.name,
                url: args.url,
                tokenSecret: args.tokenSecret,
                ...(args.catalogName === undefined ? {} : { catalogName: args.catalogName }),
                ...(args.accountLabel === undefined ? {} : { accountLabel: args.accountLabel }),
            });

            return describeOutcome(outcome);
        },
    );
    const listTool = tool(
        LIST_TOOL_NAME,
        LIST_DESCRIPTION,
        LIST_SHAPE,
        async (): Promise<AppToolResult> => {
            const apps = await operations.list();

            if (apps.length === 0) {
                return textResult('No remote servers are connected.');
            }

            const lines = apps.map(describeSummary);

            const listText = lines.join('\n');

            return textResult(listText);
        },
    );
    const removeTool = tool(
        REMOVE_TOOL_NAME,
        REMOVE_DESCRIPTION,
        REMOVE_SHAPE,
        async (args): Promise<AppToolResult> => {
            const removed = await operations.remove(args.id);

            return removed
                ? textResult('The server was removed.')
                : textResult('No connected server has that id.', true);
        },
    );

    const toolsTool = tool(
        TOOLS_TOOL_NAME,
        TOOLS_DESCRIPTION,
        TOOLS_SHAPE,
        async (args): Promise<AppToolResult> => {
            try {
                const tools = await operations.listTools(args.app);

                if (args.tool === undefined) {
                    const listText = tools.map(describeListedTool)
                        .join('\n');

                    return textResult(listText === '' ? `${args.app} has no tools.` : listText);
                }

                const found = tools.find(candidate => candidate.name === args.tool);

                return found === undefined
                    ? textResult(`${args.app} has no tool named ${args.tool}.`, true)
                    : textResult(`${found.name}: ${found.description}\nArguments: ${JSON.stringify(found.inputSchema)}`);
            } catch (error: unknown) {
                return appUseProblem(error);
            }
        },
    );
    const callTool = tool(
        CALL_TOOL_NAME,
        CALL_DESCRIPTION,
        CALL_SHAPE,
        async (args): Promise<AppToolResult> => {
            try {
                const baseArguments = args.arguments ?? {};
                const toolArguments = args.files === undefined || args.files.length === 0
                    ? baseArguments
                    : await attachWorkspaceFiles(baseArguments, args.files, workspaceDir);

                // The parts are the app's own MCP content, passed on as they are.
                return await operations.callTool(args.app, args.tool, toolArguments) as unknown as AppToolResult;
            } catch (error: unknown) {
                return appUseProblem(error);
            }
        },
    );

    return [connectTool, listTool, removeTool, toolsTool, callTool] as CloudbotTool[];
}

export { APP_TOOL_FULL_NAMES, createAppTools, isAppCallBlocked, readAppCall };
