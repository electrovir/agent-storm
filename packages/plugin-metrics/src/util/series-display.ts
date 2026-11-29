import {getSeriesColor} from '@agent-storm/core/charts';
import {viraThemeByKeys} from 'vira';
import {type PanelData} from '../metrics-api.js';
import {findLatestValue} from './series-values.js';

/**
 * The color of series past the end of the palette, for HTML. Charts read the same color off the
 * theme as `colors.axis`, since a canvas can't draw with a CSS variable.
 */
export const seriesOverflowCssColor = String(
    viraThemeByKeys.grey.foreground.placeholder.foreground.value,
);

/** The color the series' dashboard gave it, else the palette's color for its place in the panel. */
export function getPanelSeriesColor({
    color,
    index,
    isDark,
    overflowColor,
}: Readonly<{
    color: string | null | undefined;
    index: number;
    isDark: boolean;
    overflowColor: string;
}>) {
    return (
        color ||
        getSeriesColor({
            index,
            isDark,
            overflowColor,
        })
    );
}

/** Each series' latest value beside the color it's drawn in. */
export function listLatestValues({
    series,
    isDark,
    overflowColor,
}: Readonly<{
    series: Readonly<PanelData['series']>;
    isDark: boolean;
    overflowColor: string;
}>) {
    return series.map((entry, index) => {
        return {
            label: entry.label,
            value: findLatestValue(entry),
            color: getPanelSeriesColor({
                color: entry.color,
                index,
                isDark,
                overflowColor,
            }),
        };
    });
}
