import { EFFORT_LEVELS } from '../models/modelChoices.ts';
import type { ProviderModelCatalog, ProviderModelOption } from '../providers/ProviderModelCatalogs.ts';

// One row of `agy models`: a slug, a tab and a name. agy also lists models of other vendors, which CloudBot does not
// offer under Gemini.
const MODEL_ROW = /^(gemini-[a-z0-9.-]{1,58})\t(.+)$/;
const LEVEL_NAMES = EFFORT_LEVELS.join('|');
const LEVEL_SUFFIX = new RegExp(`-(${LEVEL_NAMES})$`);

// agy lists each level of a model as its own row, such as gemini-4-hydrogen-high for Gemini Hydrogen (High). The rows
// of one model become one option with its levels. The first level listed is its default. A row that ends in no known
// level is a model of its own.
function readAgyModelCatalog(output: string): ProviderModelCatalog | undefined {
    const options = new Map<string, ProviderModelOption>();
    const rows = output.split(/\r?\n/)
        .map(line => MODEL_ROW.exec(line));

    rows.forEach((row) => {
        const slug = row?.[1];
        const name = row?.[2];

        if (slug === undefined || name === undefined) {
            return;
        }

        const level = LEVEL_SUFFIX.exec(slug)?.[1];

        if (level === undefined) {
            options.set(slug, options.get(slug) ?? { id: slug, label: name, efforts: [] });

            return;
        }

        const id = slug.slice(0, -(level.length + 1));
        const label = name.replace(/ \([^()]*\)$/, '');
        const known = options.get(id) ?? { id, label, efforts: [] };
        const efforts = EFFORT_LEVELS.filter(effort => effort === level || known.efforts.includes(effort));

        options.set(id, { ...known, efforts, defaultEffort: known.defaultEffort ?? level });
    });

    const models = [...options.values()];

    return models.length === 0 ? undefined : { models, defaultModel: null, defaultEffort: null };
}

// The exact slug agy lists for a model and an effort, or undefined when it lists none. A slug that already ends in one
// of the model's levels keeps it. A level the model does not have becomes its next lower one, or its lowest.
function toAgyModel(catalog: ProviderModelCatalog, model: string, effort: string | undefined): string | undefined {
    const isListedSlug = catalog.models.some(option => option.efforts.some(level => `${option.id}-${level}` === model));
    const option = catalog.models.find(candidate => candidate.id === model);

    if (isListedSlug || option === undefined) {
        return isListedSlug ? model : undefined;
    }

    if (option.efforts.length === 0) {
        return option.id;
    }

    const levels: readonly string[] = EFFORT_LEVELS;
    const wantedRank = levels.indexOf(effort ?? option.defaultEffort ?? '');
    const level = option.efforts.findLast(offered => levels.indexOf(offered) <= wantedRank) ?? option.efforts[0] ?? '';

    return `${option.id}-${level}`;
}

export { readAgyModelCatalog, toAgyModel };
