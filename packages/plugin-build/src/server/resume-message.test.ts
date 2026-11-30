import {assert, assertWrap} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {buildResumeMessage} from './resume-message.js';

describe(buildResumeMessage.name, () => {
    it('does not nest an earlier resume message', () => {
        const firstResume = buildResumeMessage([
            'first\n\nmessage',
            'second',
        ]);

        assert.strictEquals(
            buildResumeMessage([
                buildResumeMessage([
                    firstResume,
                    'third',
                ]),
            ]),
            buildResumeMessage([
                'first\n\nmessage',
                'second',
                'third',
            ]),
        );
    });

    it('drops an earlier resume message that quoted nothing', () => {
        assert.strictEquals(buildResumeMessage([buildResumeMessage([])]), buildResumeMessage([]));
    });

    it('keeps user text that starts with the restart notice', () => {
        const message = `${buildResumeMessage([])} Continue with the second draft.`;

        assert.strictEquals(buildResumeMessage([message]).split('\n').at(-1), `> ${message}`);
    });

    it('keeps a pasted restart summary together with the instructions after it', () => {
        const pasted = buildResumeMessage([
            'Compare both drafts.',
        ]);
        const resumed = buildResumeMessage([
            `${pasted}\n\nUse the second draft.`,
        ]);

        assert.isTrue(resumed.endsWith('> > Compare both drafts.\n> \n> Use the second draft.'));
        assert.strictEquals(buildResumeMessage([resumed]), resumed);
    });

    it('keeps all quoted text when a user message repeats the quote heading', () => {
        const quoteHeading = assertWrap.isDefined(buildResumeMessage(['Example']).split('\n\n')[1]);
        const resumed = buildResumeMessage([
            `Keep this wording.\n${quoteHeading}\nThen finish the second draft.`,
            'Summarize the result.',
        ]);

        assert.strictEquals(buildResumeMessage([resumed]), resumed);
    });
});
