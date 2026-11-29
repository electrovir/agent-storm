import {assert} from '@augment-vir/assert';
import {mapObjectValues} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {ChartAxis, SeriesSummary} from '../metrics-api.js';
import {findLatestValue, seriesSummaries} from './series-values.js';

describe(findLatestValue.name, () => {
    it('reads the latest point, whatever order the points are in', () => {
        assert.strictEquals(
            findLatestValue({
                label: 'worker',
                axis: ChartAxis.Left,
                points: [
                    {
                        at: 2000,
                        value: 5,
                    },
                    {
                        at: 3000,
                        value: 7,
                    },
                    {
                        at: 1000,
                        value: 9,
                    },
                ],
            }),
            7,
        );
    });
    it('has no value for a series with no points', () => {
        assert.isUndefined(
            findLatestValue({
                label: 'worker',
                axis: ChartAxis.Left,
                points: [],
            }),
        );
    });
});

describe('seriesSummaries', () => {
    it('sums up values', () => {
        assert.deepEquals(
            mapObjectValues(seriesSummaries, (summary, {calculate}) => {
                return calculate([
                    3,
                    1,
                    2,
                ]);
            }),
            {
                [SeriesSummary.Min]: 1,
                [SeriesSummary.Max]: 3,
                [SeriesSummary.Sum]: 6,
                [SeriesSummary.Average]: 2,
            },
        );
    });
    it('has nothing to sum up for no values', () => {
        assert.deepEquals(
            mapObjectValues(seriesSummaries, (summary, {calculate}) => {
                return calculate([]);
            }),
            {
                [SeriesSummary.Min]: undefined,
                [SeriesSummary.Max]: undefined,
                [SeriesSummary.Sum]: undefined,
                [SeriesSummary.Average]: undefined,
            },
        );
    });
});
