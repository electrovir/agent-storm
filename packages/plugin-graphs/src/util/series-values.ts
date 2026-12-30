import {type PanelData, SeriesSummary} from '../graphs-api.js';

/** The value of the series' latest point, or `undefined` when it has no points. */
export function findLatestValue(series: Readonly<PanelData['series'][number]>) {
    return series.points.reduce<PanelData['series'][number]['points'][number] | undefined>(
        (latest, point) => (latest && latest.at >= point.at ? latest : point),
        undefined,
    )?.value;
}

export const seriesSummaryLabels = {
    [SeriesSummary.Min]: 'Min',
    [SeriesSummary.Max]: 'Max',
    [SeriesSummary.Sum]: 'Sum',
    [SeriesSummary.Average]: 'Average',
} as const satisfies Readonly<Record<SeriesSummary, string>>;

export function summarizeSeries(
    points: ReadonlyArray<Readonly<PanelData['series'][number]['points'][number]>>,
) {
    if (!points.length) {
        return undefined;
    }
    const values = points.map(({value}) => value);
    const sum = values.reduce((total, value) => total + value, 0);
    return {
        [SeriesSummary.Min]: values.reduce((first, second) => Math.min(first, second)),
        [SeriesSummary.Max]: values.reduce((first, second) => Math.max(first, second)),
        [SeriesSummary.Sum]: sum,
        [SeriesSummary.Average]: sum / values.length,
    } satisfies Record<SeriesSummary, number>;
}
