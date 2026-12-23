import { execFile } from 'node:child_process';

import { buildClaudeCommand } from '../agent/buildClaudeCommand.ts';
import { isClaudeModel, isEffortLevel, isValidModel } from '../models/modelChoices.ts';
import { readCliCommands } from '../providers/cliCommands.ts';
import type { ProviderModelCatalog, ProviderModelOption } from '../providers/ProviderModelCatalogs.ts';
import type { ClaudeAuthStatusOptions } from './getClaudeAuthStatus.ts';

type RunWithInput = (command: string, commandArguments: string[], environment: Record<string, string> | undefined, input: string) => Promise<string>;

interface ClaudeModelOptions extends Omit<ClaudeAuthStatusOptions, 'runCommand'> {
    runCommand?: RunWithInput;
}

// The first message of the stream-json protocol. The CLI answers it with its models and slash commands and starts no turn, since no user
// message follows. Checked with claude 2.1.352.
const INITIALIZE_LINE = `${JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } })}\n`;
const MODEL_ARGUMENTS = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--strict-mcp-config', '--setting-sources', ''];
const MODELS_TIMEOUT_MS = 30_000;
const MODELS_MAX_BUFFER = 1024 * 1024;

function runWithInput(command: string, commandArguments: string[], environment: Record<string, string> | undefined, input: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const child = execFile(command, commandArguments, { env: environment, encoding: 'utf8', timeout: MODELS_TIMEOUT_MS, maxBuffer: MODELS_MAX_BUFFER, windowsHide: true }, (error, stdout) => {
            if (error) {
                reject(new Error('Could not read the Claude models.'));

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

// An alias CloudBot does not know yet is offered by the full id behind it. The "default" row has no name of its own, so
// the picker keeps its own default.
function readModel(value: unknown): ProviderModelOption[] {
    const row = readRecord(value);
    const names = row.value === 'default' ? [] : [row.value, row.resolvedModel];
    const id = names.find((name): name is string => typeof name === 'string' && isValidModel(name) && isClaudeModel(name));
    const levels: unknown[] = Array.isArray(row.supportedEffortLevels) ? row.supportedEffortLevels : [];

    return id === undefined ? [] : [{ id, label: typeof row.displayName === 'string' ? row.displayName : id, efforts: levels.filter(isEffortLevel) }];
}

// The models the claude CLI offers in its own picker and its slash commands, or undefined when it lists no model.
async function getClaudeModelCatalog(options: ClaudeModelOptions): Promise<ProviderModelCatalog | undefined> {
    const invocation = buildClaudeCommand(options.claudePath, MODEL_ARGUMENTS, options.agentUser, options.configDir);
    const runCommand = options.runCommand ?? runWithInput;
    const output = await runCommand(invocation.command, invocation.args, invocation.env, INITIALIZE_LINE);
    const answer = output.split('\n')
        .map(readLine)
        .find(message => message.type === 'control_response');
    const outer = readRecord(answer?.response);
    const response = readRecord(outer.response);
    const rows: unknown[] = Array.isArray(response.models) ? response.models : [];
    const listed = rows.flatMap(readModel);
    const models = listed.filter((model, index) => listed.findIndex(other => other.id === model.id) === index);

    return models.length === 0 ? undefined : { models, defaultModel: null, defaultEffort: null, commands: readCliCommands(response.commands, 'claude') };
}

export { getClaudeModelCatalog };
