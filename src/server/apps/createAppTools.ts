import { tool } from '../agent/cloudbotTool.ts';
import { z } from 'zod/v4';

import type { CloudbotTool } from '../agent/createProfileToolServer.ts';
import { PROFILE_SERVER_NAME } from '../agent/createProfileToolServer.ts';
import type { ConnectedAppSummary } from '../../shared/connectedApps.ts';
import type { ToolCall } from '../agent/AgentRunner.ts';
import { AI_MEMORY_SERVER_NAME } from '../../shared/aiMemory.ts';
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
const CALL_DESCRIPTION = 'Run one tool of a connected app. It works at once, also for an app the owner connected a moment ago. Read the arguments with app_tools first. The call gets the same review as any tool of that app.';
const MAX_TOOL_NAME_LENGTH = 128;
const MAX_LISTED_DESCRIPTION_LENGTH = 200;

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
const CALL_SHAPE = { app: APP_NAME_SHAPE, tool: TOOL_NAME_SHAPE, arguments: ARGUMENTS_SHAPE.optional() };
const callSchema = z.object(CALL_SHAPE);
const CALL_TOOL_FULL_NAME = `mcp__${PROFILE_SERVER_NAME}__${CALL_TOOL_NAME}`;
const RESERVED_APP_NAMES = [PROFILE_SERVER_NAME, AI_MEMORY_SERVER_NAME];

// The review of app_call judges the call of the app inside it, under the name the app's own tool has. So the cards, the
// rules and the audit log are the same on every provider. Undefined for any other call, null for one that cannot run.
function readAppCall(call: ToolCall): ToolCall | null | undefined {
    if (call.toolName !== CALL_TOOL_FULL_NAME) {
        return undefined;
    }

    const parsed = callSchema.safeParse(call.input);

    // The names of CloudBot's own servers have tools that run with no review, so an app call never takes one.
    if (!parsed.success || RESERVED_APP_NAMES.includes(parsed.data.app)) {
        return null;
    }

    return { ...call, toolName: `mcp__${parsed.data.app}__${parsed.data.tool}`, input: parsed.data.arguments ?? {} };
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
    return textResult(error instanceof AppUseError ? error.message : 'The app could not be used.', true);
}

function textResult(text: string, isError = false): AppToolResult {
    const content = { type: 'text' as const, text };

    return isError ? { content: [content], isError: true } : { content: [content] };
}

// The reply to the bot for each outcome. It says what to do next, and never repeats a token.
function describeOutcome(outcome: ConnectOutcome): AppToolResult {
    if (outcome.outcome === 'connected') {
        return textResult(`Connected ${outcome.name}. It has ${String(outcome.toolCount)} tools, ready now. See them with app_tools and run them with app_call.`);
    }

    if (outcome.outcome === 'needs_token') {
        return textResult(`${outcome.name} needs a token. Ask the owner for it with request_secret, for the site ${outcome.origin}, then call app_connect again with tokenSecret set to that secret name.`);
    }

    return textResult(outcome.problem, true);
}

function describeSummary(app: ConnectedAppSummary): string {
    const problemText = app.problem === undefined ? '' : `, ${app.problem}`;

    return `- ${app.id}: ${app.name}, ${app.url}, ${app.status}, ${String(app.toolCount)} tools${problemText}`;
}

function createAppTools(operations: AppToolOperations, botId: string): CloudbotTool[] {
    const connectTool = tool(
        CONNECT_TOOL_NAME,
        CONNECT_DESCRIPTION,
        CONNECT_SHAPE,
        async (args): Promise<AppToolResult> => {
            const outcome = await operations.connect(botId, {
                name: args.name,
                url: args.url,
                tokenSecret: args.tokenSecret,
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
                // The parts are the app's own MCP content, passed on as they are.
                return await operations.callTool(args.app, args.tool, args.arguments ?? {}) as unknown as AppToolResult;
            } catch (error: unknown) {
                return appUseProblem(error);
            }
        },
    );

    return [connectTool, listTool, removeTool, toolsTool, callTool] as CloudbotTool[];
}

export { APP_TOOL_FULL_NAMES, createAppTools, isAppCallBlocked, readAppCall };
