// Prints the slash commands agy offers, as one JSON list. Headless agy does not report them, so this opens a session of
// its ACP server, which lists them before any prompt, and ends it. No model turn runs. It runs as the bot user with the
// sign-in agy saved in this home.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const TIMEOUT_MS = 20000;
// The sign-in of a Gemini subscription in the ACP server of agy.
const SIGN_IN_METHOD = 'oauth-personal';

const child = spawn('/usr/local/bin/agy', ['acp'], { cwd: '/tmp', stdio: ['pipe', 'pipe', 'ignore'] });
const answers = new Map();
let nextId = 0;

function end(code) {
    child.kill('SIGKILL');
    process.exit(code);
}

function call(method, params) {
    nextId += 1;
    const id = nextId;

    return new Promise((resolve) => {
        answers.set(id, resolve);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
}

async function openSession() {
    await call('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'cloudbot', version: '1' } });

    const sessionParams = { cwd: '/tmp', mcpServers: [] };
    const opened = await call('session/new', sessionParams);

    if (opened.error === undefined) {
        return;
    }

    const signedIn = await call('authenticate', { methodId: SIGN_IN_METHOD });
    const reopened = signedIn.error === undefined ? await call('session/new', sessionParams) : signedIn;

    if (reopened.error !== undefined) {
        end(1);
    }
}

child.on('error', () => {
    end(1);
});
child.on('exit', () => {
    end(1);
});
child.stdin.on('error', () => undefined);
setTimeout(() => {
    end(1);
}, TIMEOUT_MS);

createInterface({ input: child.stdout })
    .on('line', (line) => {
        let message;

        try {
            message = JSON.parse(line);
        } catch {
            return;
        }

        const update = message.params?.update;

        if (update?.sessionUpdate === 'available_commands_update' && Array.isArray(update.availableCommands)) {
            process.stdout.write(`${JSON.stringify(update.availableCommands)}\n`, () => {
                end(0);
            });

            return;
        }

        if (message.method === undefined) {
            answers.get(message.id)?.(message);
            answers.delete(message.id);
        }
    });

await openSession();
