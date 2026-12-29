import { execFile } from 'node:child_process';

import { buildClaudeCommand } from '../agent/buildClaudeCommand.ts';
import type { ClaudeAuthStatusOptions } from './getClaudeAuthStatus.ts';

type RunWithInput = (command: string, commandArguments: string[], environment: Record<string, string> | undefined, input: string) => Promise<string>;

interface AskClaudeCliOptions extends Omit<ClaudeAuthStatusOptions, 'runCommand'> {
    runCommand?: RunWithInput | undefined;
}

// One control request of the stream-json protocol. The CLI answers it and starts no turn, since no user message follows.
const ASK_ARGUMENTS = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--strict-mcp-config', '--setting-sources', ''];
const ASK_TIMEOUT_MS = 30_000;
const ASK_MAX_BUFFER = 1024 * 1024;

function hasControlResponse(stdout: string): boolean {
    return stdout.split('\n')
        .map(readLine)
        .some(message => message.type === 'control_response');
}

function runWithInput(command: string, commandArguments: string[], environment: Record<string, string> | undefined, input: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const child = execFile(command, commandArguments, { env: environment, encoding: 'utf8', timeout: ASK_TIMEOUT_MS, maxBuffer: ASK_MAX_BUFFER, windowsHide: true }, (error, stdout) => {
            if (error) {
                // Closing stdin right after the control request can make some CLI builds exit non-zero after answering.
                if (typeof stdout === 'string' && hasControlResponse(stdout)) {
                    resolve(stdout);

                    return;
                }

                reject(new Error('The Claude CLI did not answer.'));

                return;
            }

            resolve(stdout);
        });

        // A CLI that ends early closes its input. The callback above reports that.
        child.stdin?.on('error', () => undefined);
        child.stdin?.end(input);
    });
}

function readRecord(value: unknown): Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function readLine(line: string): Record<string, unknown> {
    try {
        const parsed: unknown = JSON.parse(line);

        return readRecord(parsed);
    } catch {
        return {};
    }
}

// The answer of the claude CLI to one control request. It is empty when the CLI does not know the request.
async function askClaudeCli(options: AskClaudeCliOptions, requestId: string, request: Record<string, unknown>): Promise<Record<string, unknown>> {
    const invocation = buildClaudeCommand(options.claudePath, ASK_ARGUMENTS, options.agentUser, options.configDir);
    const runCommand = options.runCommand ?? runWithInput;
    const input = `${JSON.stringify({ type: 'control_request', request_id: requestId, request })}\n`;
    const output = await runCommand(invocation.command, invocation.args, invocation.env, input);
    const answer = output.split('\n')
        .map(readLine)
        .find(message => message.type === 'control_response');
    const outer = readRecord(answer?.response);

    return readRecord(outer.response);
}

export { askClaudeCli, readRecord };
export type { AskClaudeCliOptions };
