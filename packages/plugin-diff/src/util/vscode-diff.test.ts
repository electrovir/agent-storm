import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {diffConfig} from './vscode-diff.js';

/** The text each change replaces, as read back through its offsets. */
function readChanges({before, after}: Readonly<{before: string; after: string}>) {
    return (
        diffConfig.override?.(before, after).map((change) => {
            return {
                removed: before.slice(change.fromA, change.toA),
                added: after.slice(change.fromB, change.toB),
            };
        }) ?? []
    );
}

describe('diffConfig', () => {
    it('reports no changes for equal text', () => {
        assert.deepEquals(
            readChanges({
                before: 'one\ntwo\n',
                after: 'one\ntwo\n',
            }),
            [],
        );
    });

    it('maps a middle edit to offsets that read back the edited text', () => {
        assert.deepEquals(
            readChanges({
                before: 'one\ntwo\nthree',
                after: 'one\nTWO\nthree',
            }),
            [
                {
                    removed: 'two',
                    added: 'TWO',
                },
            ],
        );
    });

    it('maps lines added past the last line to the end of the text', () => {
        assert.deepEquals(
            readChanges({
                before: 'one\n',
                after: 'one\ntwo\n',
            }),
            [
                {
                    removed: '',
                    added: 'two\n',
                },
            ],
        );
    });

    it('diffs against empty text', () => {
        assert.deepEquals(
            readChanges({
                before: '',
                after: 'one',
            }),
            [
                {
                    removed: '',
                    added: 'one',
                },
            ],
        );
    });
});
