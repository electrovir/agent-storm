import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {ChartAxis, SeriesSummary} from '../graphs-api.js';
import {findLatestValue, summarizeSeries} from './series-values.js';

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

describe(summarizeSeries.name, () => {
    it('summarizes the values in the series', () => {
        assert.deepEquals(
            summarizeSeries([
                {
                    at: 2000,
                    value: -3,
                },
                {
                    at: 1000,
                    value: 1,
                },
                {
                    at: 3000,
                    value: 8,
                },
            ]),
            {
                [SeriesSummary.Min]: -3,
                [SeriesSummary.Max]: 8,
                [SeriesSummary.Sum]: 6,
                [SeriesSummary.Average]: 2,
            },
        );
    });
    it('has nothing to sum up for no values', () => {
        assert.isUndefined(summarizeSeries([]));
    });
});
