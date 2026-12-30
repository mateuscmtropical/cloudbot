import { baseProviderOf } from './providerAccounts.ts';
import type { ProviderAccountId } from './providerAccounts.ts';
import type { ProviderId } from './providerIds.ts';

interface CliCommand {
    name: string;
    description: string;
}

const COMMAND_NAME = /^[a-z0-9][\w:.-]{0,63}$/i;
const DESCRIPTION_LENGTH = 160;

// CLIs do not say which commands are unsafe here, so this short list leaves those out. A name no CLI reports does nothing.
const BLOCKED_COMMANDS = new Set([
    // The sign-in and the process belong to CloudBot.
    'login',
    'logout',
    'auth',
    'exit',
    'quit',
    'doctor',
    // CloudBot keeps the session, so the CLI must not start, swap or rename one.
    'clear',
    'new',
    'reset',
    'resume',
    'rename',
    'fork',
    // The model, the permissions, the servers and the settings have their own controls, and some of them their own approvals.
    'model',
    'effort',
    'fast',
    'config',
    'settings',
    'permissions',
    'allow-all',
    'yolo',
    'approval-mode',
    'mode',
    'add-dir',
    'hooks',
    'mcp',
    'plugin',
    'extensions',
    'update-config',
    'fewer-permission-prompts',
    'auto-mode-setup',
    'autocompact',
    'output-style',
    'reload-plugins',
    'reload-skills',
    'plugin-authoring',
    // A bot gets a new skill only after the owner approved its text on a card.
    'skill-creator',
    'skill-installer',
    'run-skill-generator',
    // They change or need the terminal of the CLI.
    'color',
    'theme',
    'focus',
    'debug',
    'heapdump',
    'agents',
    'workflow-launch-exec',
    'create-statusline',
]);

// The same reasons for the names the other CLIs use. Claude has a few of these names for commands that work here, such as loop.
const BLOCKED_OUTSIDE_CLAUDE = new Set([
    'session',
    'teleport',
    'remote',
    'always-approve',
    'autopilot',
    'reset-allowed-tools',
    'sandbox',
    'remove-dir',
    'directory',
    'cwd',
    'escalate',
    'advisor',
    'mcp-config',
    'proxy-setup',
    'reload',
    'skills',
    'learn',
    'curator',
    'extension-creator',
    'vibe:skill-creator',
    'vibe:create-plugin',
    // They bring in the servers, skills or settings of another CLI, or install a program.
    'import-config',
    'import-from-cc-codex',
    'vibe:import',
    'update',
    'leanstall',
    'unleanstall',
    'zvec-grep-install',
    // They send the session to the maker of the CLI or to a link, without a question.
    'feedback',
    'bug',
    'share',
    'index',
    // Their timers end with the process of the turn. CloudBot has routines for that.
    'loop',
    'schedule',
    'every',
    'after',
    // It puts old versions of files back without a question.
    'restore',
    'docs',
]);

// Commands that a CLI lists but that do not work in a turn of CloudBot. Each was run on the real CLI.
const UNUSABLE_COMMANDS: Partial<Record<ProviderId, ReadonlySet<string>>> = {
    // It answers before its agents start, and a second request stops them. The other one only starts work for the background.
    copilot: new Set(['fleet', 'subconscious']),
    // The first two run in the background and end with the process of the turn. The last one answers with nothing.
    grok: new Set(['deep-research', 'workflow', 'context']),
    // It runs in the background and ends with the process of the turn.
    kimi: new Set(['compact']),
    // The first one works in turns that Qwen starts by itself after the answer, and the second one sets a timer. Both end with the
    // process of the turn. Workflows are off in its settings. The last one fills the chat with its progress in JSON.
    qwen: new Set(['goal', 'autofix-pr', 'workflows', 'insight']),
};

// These work in the terminal of agy but not in the headless mode that runs a turn: usage ends in an error and compact goes to
// the model as text. The others use agy services that CloudBot refuses, see REFUSED_TOOLS in AgyEngine.ts, or write skills
// and hooks, which need the approval of the owner.
const AGY_UNUSABLE_COMMANDS = new Set(['usage', 'compact', 'schedule', 'browser', 'run-workflow', 'swarm', 'teamwork', 'learn', 'agy-customizations']);

function readRecord(value: unknown): Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

// The commands a CLI reported, as Claude and the ACP agents send them. Rows that are not usable in the chat are left out.
// An additional account such as "gemini--work" hides the same commands as its base provider.
function readCliCommands(value: unknown, providerAccount: ProviderAccountId): CliCommand[] {
    const rows: unknown[] = Array.isArray(value) ? value : [];
    const provider: ProviderId = baseProviderOf(providerAccount) ?? 'claude';
    const isHidden = (name: string): boolean => BLOCKED_COMMANDS.has(name)
        || (provider !== 'claude' && BLOCKED_OUTSIDE_CLAUDE.has(name))
        || UNUSABLE_COMMANDS[provider]?.has(name) === true;

    return rows.flatMap((row) => {
        const { name, description, menuDescription } = readRecord(row);

        const lowerName = typeof name === 'string' ? name.toLowerCase() : '';

        if (typeof name !== 'string' || !COMMAND_NAME.test(name) || isHidden(lowerName)) {
            return [];
        }

        const text = [menuDescription, description].find((candidate): candidate is string => typeof candidate === 'string') ?? '';
        const oneLine = text.replace(/\s+/g, ' ');

        return [{ name, description: oneLine.slice(0, DESCRIPTION_LENGTH) }];
    });
}

// The list that docker/agy-commands.js prints. It throws when the output is not JSON.
function readAgyCommands(output: string): CliCommand[] {
    const listed: unknown = JSON.parse(output);
    const commands = readCliCommands(listed, 'gemini');

    return commands.filter(({ name }) => {
        const lowerName = name.toLowerCase();

        return !AGY_UNUSABLE_COMMANDS.has(lowerName);
    });
}

// The name in a message such as "/review src". Undefined for any other text.
function readCommandName(text: string): string | undefined {
    return /^\/(\S+)/.exec(text)?.[1];
}

export { readAgyCommands, readCliCommands, readCommandName };
export type { CliCommand };
