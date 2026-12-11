// cspell:word shouldnt

import {assert} from '@augment-vir/assert';
import {createArray} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {ThreadItemKind} from '../build-api.js';
import {
    createThreadTitle,
    createThreadTitlePrompt,
    createWorktreeName,
    isPlaceholderWorktreeName,
    parseGeneratedTabName,
    parseGeneratedTitle,
} from './thread-names.js';

describe(createThreadTitlePrompt.name, () => {
    it('keeps the first message and the last six nonempty messages in order', () => {
        const first = {
            kind: ThreadItemKind.UserMessage,
            text: 'First request.',
        };
        let omittedTextReads = 0;
        const omitted = new Proxy(first, {
            get(message, key, receiver) {
                if (key === 'text') {
                    omittedTextReads++;
                }
                return Reflect.get(message, key, receiver);
            },
        });
        const prompt = createThreadTitlePrompt({
            items: [
                {
                    kind: ThreadItemKind.Command,
                    text: 'Unquoted command',
                },
                first,
                omitted,
                ...createArray(8, (index) => {
                    return {
                        kind: ThreadItemKind.AssistantMessage,
                        text: `Reply ${index}.`,
                    };
                }),
                {
                    kind: ThreadItemKind.UserMessage,
                    text: '\n  \t',
                },
                first,
            ],
        });
        assert.strictEquals(omittedTextReads, 0);
        assert.deepEquals(
            Array.from(prompt.matchAll(/<(?:user|assistant)>\n([^\n]+)/g), (match) => match[1]),
            [
                'First request.',
                'Reply 3.',
                'Reply 4.',
                'Reply 5.',
                'Reply 6.',
                'Reply 7.',
                'First request.',
            ],
        );
    });
});

describe(createThreadTitle.name, () => {
    it('uses the first non-empty line', () => {
        assert.strictEquals(createThreadTitle('\n  Fix the build  \nmore detail'), 'Fix the build');
    });

    it('shortens a long line', () => {
        assert.strictEquals(createThreadTitle('word '.repeat(30)), `${'word '.repeat(12).trim()}…`);
    });
});

describe(parseGeneratedTitle.name, () => {
    it('strips quotes, markdown, and a trailing period', () => {
        assert.strictEquals(
            parseGeneratedTitle('\n"**Fix the flaky build.**"\nextra'),
            'Fix the flaky build',
        );
    });

    it('drops a title label', () => {
        assert.strictEquals(parseGeneratedTitle('Title: Add dark mode'), 'Add dark mode');
    });

    it('is undefined for an empty reply', () => {
        assert.isUndefined(parseGeneratedTitle('  \n "" '));
    });

    it('is undefined when the model cannot tell what the work is', () => {
        assert.isUndefined(parseGeneratedTitle('"UNKNOWN."'));
    });

    it('is undefined when the model answers the conversation instead', () => {
        assert.isUndefined(
            parseGeneratedTitle(
                'Nothing has changed yet. I measured the scope and stopped before building.',
            ),
        );
    });

    it('is undefined for a long single-sentence reply', () => {
        assert.isUndefined(
            parseGeneratedTitle('Port every legacy insurance report to the per-payer system'),
        );
    });
});

describe(parseGeneratedTabName.name, () => {
    it('accepts two words', () => {
        assert.strictEquals(parseGeneratedTabName('"Auth bug."'), 'Auth bug');
    });

    it('keeps the last two words of a longer reply', () => {
        assert.strictEquals(parseGeneratedTabName('Task modal markdown'), 'modal markdown');
    });
});

describe(isPlaceholderWorktreeName.name, () => {
    it('matches a name made without a title', () => {
        assert.isTrue(isPlaceholderWorktreeName(createWorktreeName('')));
    });

    it('does not match a name made from a title', () => {
        assert.isFalse(isPlaceholderWorktreeName(createWorktreeName('Fix the build')));
    });
});

describe(createWorktreeName.name, () => {
    it('slugs the title and adds a suffix', () => {
        assert.matches(createWorktreeName('Fix: the Build!'), /^fix-the-build-[a-z0-9]{6}$/);
    });

    it('drops apostrophes and cuts at a word boundary', () => {
        assert.matches(
            createWorktreeName("These shouldn't be logging to Sentry https://example.com/path"),
            /^these-shouldnt-be-logging-to-sentry-[a-z0-9]{6}$/,
        );
    });

    it('falls back for a title with no letters or digits', () => {
        assert.matches(createWorktreeName('???'), /^thread-[a-z0-9]{6}$/);
    });
});
