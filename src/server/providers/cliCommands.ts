interface CliCommand {
    name: string;
    description: string;
}

const COMMAND_NAME = /^[a-z0-9][\w:.-]{0,63}$/i;
const DESCRIPTION_LENGTH = 160;

// CLIs do not say which commands are unsafe here, so this short list leaves those out. A name no CLI reports does nothing.
const BLOCKED_COMMANDS = new Set([
    // The sign-in and the process belong to CloudBot.
    'login', 'logout', 'auth', 'exit', 'quit', 'doctor',
    // CloudBot keeps the session, so the CLI must not start, swap or rename one.
    'clear', 'new', 'reset', 'resume', 'rename', 'fork',
    // The model, the permissions, the servers and the settings have their own controls, and some of them their own approvals.
    'model', 'effort', 'fast', 'config', 'settings', 'permissions', 'allow-all', 'yolo', 'approval-mode', 'mode', 'add-dir', 'hooks', 'mcp', 'plugin',
    'extensions', 'update-config', 'fewer-permission-prompts', 'auto-mode-setup', 'autocompact', 'output-style', 'reload-plugins', 'reload-skills', 'plugin-authoring',
    // A bot gets a new skill only after the owner approved its text on a card.
    'skill-creator', 'skill-installer', 'run-skill-generator',
    // They change or need the terminal of the CLI.
    'color', 'theme', 'focus', 'debug', 'heapdump', 'agents', 'workflow-launch-exec', 'create-statusline',
]);

function readRecord(value: unknown): Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

// The commands a CLI reported, as Claude and the ACP agents send them. Rows that are not usable in the chat are left out.
function readCliCommands(value: unknown): CliCommand[] {
    const rows: unknown[] = Array.isArray(value) ? value : [];

    return rows.flatMap((row) => {
        const { name, description, menuDescription } = readRecord(row);

        const lowerName = typeof name === 'string' ? name.toLowerCase() : '';

        if (typeof name !== 'string' || !COMMAND_NAME.test(name) || BLOCKED_COMMANDS.has(lowerName)) {
            return [];
        }

        const text = [menuDescription, description].find((candidate): candidate is string => typeof candidate === 'string') ?? '';
        const oneLine = text.replace(/\s+/g, ' ');

        return [{ name, description: oneLine.slice(0, DESCRIPTION_LENGTH) }];
    });
}

// The name in a message such as "/review src". Undefined for any other text.
function readCommandName(text: string): string | undefined {
    return /^\/(\S+)/.exec(text)?.[1];
}

export { readCliCommands, readCommandName };
export type { CliCommand };
