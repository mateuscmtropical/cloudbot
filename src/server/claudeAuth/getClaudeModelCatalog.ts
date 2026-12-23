import { isClaudeModel, isEffortLevel, isValidModel } from '../models/modelChoices.ts';
import { readCliCommands } from '../providers/cliCommands.ts';
import type { ProviderModelCatalog, ProviderModelOption } from '../providers/ProviderModelCatalogs.ts';
import { askClaudeCli, readRecord } from './askClaudeCli.ts';
import type { AskClaudeCliOptions } from './askClaudeCli.ts';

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
async function getClaudeModelCatalog(options: AskClaudeCliOptions): Promise<ProviderModelCatalog | undefined> {
    // Checked with claude 2.1.352.
    const response = await askClaudeCli(options, 'models', { subtype: 'initialize' })
        .catch(() => {
            throw new Error('Could not read the Claude models.');
        });
    const rows: unknown[] = Array.isArray(response.models) ? response.models : [];
    const listed = rows.flatMap(readModel);
    const models = listed.filter((model, index) => listed.findIndex(other => other.id === model.id) === index);

    return models.length === 0 ? undefined : { models, defaultModel: null, defaultEffort: null, commands: readCliCommands(response.commands, 'claude') };
}

export { getClaudeModelCatalog };
