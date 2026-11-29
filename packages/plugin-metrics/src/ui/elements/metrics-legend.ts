import {type readChartTheme} from '@agent-storm/core/charts';
import {LegendPosition} from '../../metrics-api.js';

const legendPositions: Readonly<Record<LegendPosition, 'bottom' | 'right' | undefined>> = {
    [LegendPosition.Bottom]: 'bottom',
    [LegendPosition.Right]: 'right',
    [LegendPosition.Hidden]: undefined,
};

/** Chart.js legend options for where the dashboard put the legend. */
export function buildLegendOptions({
    legendPosition,
    isShown,
    theme,
}: Readonly<{
    legendPosition: LegendPosition;
    /** False hides the legend wherever the dashboard put it. */
    isShown: boolean;
    theme: Readonly<ReturnType<typeof readChartTheme>>;
}>) {
    return {
        display: isShown && legendPositions[legendPosition] != undefined,
        position: legendPositions[legendPosition] || 'bottom',
        align: 'start',
        labels: {
            color: theme.colors.legend,
            font: theme.scale.ticks.font,
            boxWidth: 10,
            boxHeight: 10,
        },
    } as const;
}
