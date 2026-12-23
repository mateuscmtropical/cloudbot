import { describe, expect, it } from 'vitest';

import type { SlashCommandSummary } from '../shared/providerTypes.ts';
import { findCommandMatches, findSlashQuery, hasSlashWord, insertCommand, splitCommandText } from './slashCommands.ts';

const COMMANDS: SlashCommandSummary[] = [
    { name: 'weekly-report', description: 'Weekly report', kind: 'skill' },
    { name: 'review', description: 'Review the diff', kind: 'command' },
    { name: 'review:deep', description: 'Review it twice', kind: 'command' },
];

function commandTexts(text: string): string[] {
    return splitCommandText(text, COMMANDS)
        .filter(part => part.isCommand)
        .map(part => part.text);
}

describe('hasSlashWord', () => {
    it('sees a / that starts a word, not one inside a word or an address', () => {
        expect(hasSlashWord('/'))
            .toBe(true);
        expect(hasSlashWord('run\n/review'))
            .toBe(true);
        expect(hasSlashWord('and/or https://example.com/review'))
            .toBe(false);
    });
});

describe('findSlashQuery', () => {
    it('reads the word under the caret', () => {
        expect(findSlashQuery('run /rev now', 8))
            .toEqual({ text: 'run /rev now', start: 4, end: 8, typed: 'rev' });
        expect(findSlashQuery('run /rev now', 6)?.typed)
            .toBe('rev');
    });

    it('finds nothing before the /, past the word or in another word', () => {
        expect(findSlashQuery('run /rev now', 4))
            .toBeUndefined();
        expect(findSlashQuery('run /rev now', 9))
            .toBeUndefined();
        expect(findSlashQuery('and/or', 6))
            .toBeUndefined();
    });
});

describe('findCommandMatches', () => {
    it('matches any part of the name, in any case', () => {
        const names = findCommandMatches('RE', COMMANDS)
            .map(command => command.name);

        expect(names)
            .toEqual(['weekly-report', 'review', 'review:deep']);
        expect(findCommandMatches('zzz', COMMANDS))
            .toEqual([]);
    });
});

describe('insertCommand', () => {
    it('replaces the typed word and leaves the caret after one space', () => {
        expect(insertCommand({ text: 'run /rev now', start: 4, end: 8, typed: 'rev' }, 'review'))
            .toEqual({ text: 'run /review now', caret: 12 });
        expect(insertCommand({ text: '/', start: 0, end: 1, typed: '' }, 'review'))
            .toEqual({ text: '/review ', caret: 8 });
        expect(insertCommand({ text: '/re\nmore', start: 0, end: 3, typed: 're' }, 'review'))
            .toEqual({ text: '/review \nmore', caret: 8 });
    });
});

describe('splitCommandText', () => {
    it('marks the known commands anywhere in the text and keeps every character', () => {
        const text = '/review the file,\nthen /weekly-report.  Not /reviews or /etc/hosts';
        const joined = splitCommandText(text, COMMANDS)
            .map(part => part.text)
            .join('');

        expect(joined)
            .toBe(text);
        expect(commandTexts(text))
            .toEqual(['/review', '/weekly-report']);
    });

    it('takes the whole name when it holds a mark, and leaves out the mark after it', () => {
        expect(commandTexts('(no) /review:deep, /review: yes'))
            .toEqual(['/review:deep', '/review']);
    });

    it('gives one plain part without a command, and none for an empty text', () => {
        expect(splitCommandText('hello /unknown', COMMANDS))
            .toEqual([{ text: 'hello /unknown', isCommand: false }]);
        expect(splitCommandText('', COMMANDS))
            .toEqual([]);
    });
});
