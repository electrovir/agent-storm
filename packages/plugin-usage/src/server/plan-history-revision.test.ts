import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {isPlanHistoryStale} from './plan-history-revision.js';

describe(isPlanHistoryStale.name, () => {
    it('is false only when the client already has the current revision', () => {
        assert.deepEquals(
            [
                isPlanHistoryStale({
                    knownRevision: 'a',
                    currentRevision: 'a',
                }),
                isPlanHistoryStale({
                    knownRevision: 'a',
                    currentRevision: 'b',
                }),
                isPlanHistoryStale({
                    knownRevision: undefined,
                    currentRevision: 'a',
                }),
            ],
            [
                false,
                true,
                true,
            ],
        );
    });
});
