import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {CloudWatchQueryKind} from '../metrics-api.js';
import {getFreeQueryId} from './cloudwatch-query.js';

describe(getFreeQueryId.name, () => {
    it('fills the first gap among ids of the same kind', () => {
        const takenIds = [
            'm1',
            'm3',
            'e1',
        ];
        assert.deepEquals(
            [
                getFreeQueryId({
                    takenIds,
                    kind: CloudWatchQueryKind.Metric,
                }),
                getFreeQueryId({
                    takenIds,
                    kind: CloudWatchQueryKind.Expression,
                }),
            ],
            [
                'm2',
                'e2',
            ],
        );
    });
    it('starts at one', () => {
        assert.strictEquals(
            getFreeQueryId({
                takenIds: [],
                kind: CloudWatchQueryKind.Metric,
            }),
            'm1',
        );
    });
});
