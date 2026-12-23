import type { SlashCommandSummary } from '../shared/providerTypes.ts';

// The word after a / that the person is writing now, and where it sits in the text.
interface SlashQuery {
    text: string;
    start: number;
    end: number;
    typed: string;
}

// A stretch of the text, and whether it is a / command.
interface TextPart {
    text: string;
    isCommand: boolean;
}

const SLASH_WORD = /(?<!\S)\/\S*/g;
// A command at the end of a sentence keeps its color. The mark after it is not part of the name.
const TRAILING_MARKS = /[.,;:!?)\]}"']+$/;

function hasSlashWord(text: string): boolean {
    return /(?<!\S)\//.test(text);
}

// The word with the caret in it, when it starts with a /. Nothing when the caret is before the / or in another word.
function findSlashQuery(text: string, caret: number): SlashQuery | undefined {
    const words = [...text.matchAll(SLASH_WORD)];
    const word = words.find(match => caret > match.index && caret <= match.index + match[0].length);

    if (word === undefined) {
        return undefined;
    }

    return { text, start: word.index, end: word.index + word[0].length, typed: word[0].slice(1) };
}

// The skills and commands whose name holds what was typed after the /.
function findCommandMatches(typed: string, commands: SlashCommandSummary[]): SlashCommandSummary[] {
    const wanted = typed.toLowerCase();

    return commands.filter(command => command.name.toLowerCase()
        .includes(wanted));
}

// Puts a picked command in place of the word that was typed, and says where the caret goes: after the space behind it.
function insertCommand(query: SlashQuery, name: string): { text: string; caret: number } {
    const rest = query.text.slice(query.end);
    const command = `/${name}`;
    const separator = rest.startsWith(' ') ? '' : ' ';

    return {
        text: `${query.text.slice(0, query.start)}${command}${separator}${rest}`,
        caret: query.start + command.length + 1,
    };
}

function readCommandLength(word: string, names: Set<string>): number {
    const name = word.slice(1);

    if (names.has(name)) {
        return word.length;
    }

    const bareName = name.replace(TRAILING_MARKS, '');

    return names.has(bareName) ? bareName.length + 1 : 0;
}

// Splits the text at the commands it names. The parts joined give the text back. Without a known command it is one part.
function splitCommandText(text: string, commands: SlashCommandSummary[]): TextPart[] {
    const commandNames = commands.map(command => command.name);
    const names = new Set(commandNames);
    const words = [...text.matchAll(SLASH_WORD)];
    const parts: TextPart[] = [];
    let position = 0;

    words.forEach((match) => {
        const length = readCommandLength(match[0], names);

        if (length === 0) {
            return;
        }

        if (match.index > position) {
            parts.push({ text: text.slice(position, match.index), isCommand: false });
        }

        position = match.index + length;
        parts.push({ text: text.slice(match.index, position), isCommand: true });
    });

    if (position < text.length) {
        parts.push({ text: text.slice(position), isCommand: false });
    }

    return parts;
}

export { findCommandMatches, findSlashQuery, hasSlashWord, insertCommand, splitCommandText };
export type { SlashQuery, TextPart };
