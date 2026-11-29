import {type PanelData, SeriesSummary} from '../metrics-api.js';

/** The value of the series' latest point, or `undefined` when it has no points. */
export function findLatestValue(series: Readonly<PanelData['series'][number]>) {
    return series.points.reduce<PanelData['series'][number]['points'][number] | undefined>(
        (latest, point) => (latest && latest.at >= point.at ? latest : point),
        undefined,
    )?.value;
}

function sumValues(values: ReadonlyArray<number>) {
    return values.reduce((sum, value) => sum + value, 0);
}

/** Each table column that sums up a series' values. Each is `undefined` for a series with none. */
export const seriesSummaries: Readonly<
    Record<
        SeriesSummary,
        Readonly<{
            label: string;
            calculate: (values: ReadonlyArray<number>) => number | undefined;
        }>
    >
> = {
    [SeriesSummary.Min]: {
        label: 'Min',
        calculate(values) {
            return values.length ? values.reduce((min, value) => Math.min(min, value)) : undefined;
        },
    },
    [SeriesSummary.Max]: {
        label: 'Max',
        calculate(values) {
            return values.length ? values.reduce((max, value) => Math.max(max, value)) : undefined;
        },
    },
    [SeriesSummary.Sum]: {
        label: 'Sum',
        calculate(values) {
            return values.length ? sumValues(values) : undefined;
        },
    },
    [SeriesSummary.Average]: {
        label: 'Average',
        calculate(values) {
            return values.length ? sumValues(values) / values.length : undefined;
        },
    },
};
