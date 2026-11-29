/**
 * Series colors in the order series take them, each with a step for light mode and one for dark
 * mode. Neighbors stay apart for colorblind readers.
 */
const seriesColors = [
    {
        light: '#2a78d6',
        dark: '#3987e5',
    },
    {
        light: '#eb6834',
        dark: '#d95926',
    },
    {
        light: '#1baf7a',
        dark: '#199e70',
    },
    {
        light: '#eda100',
        dark: '#c98500',
    },
    {
        light: '#e87ba4',
        dark: '#d55181',
    },
    {
        light: '#008300',
        dark: '#008300',
    },
    {
        light: '#6250d6',
        dark: '#9085e9',
    },
    {
        light: '#e34948',
        dark: '#e66767',
    },
] as const satisfies ReadonlyArray<
    Readonly<{
        light: string;
        dark: string;
    }>
>;

/**
 * The color of the series at `index`. Series past the palette all get `overflowColor` instead of a
 * repeated color, which would read as the same series.
 */
export function getSeriesColor({
    index,
    isDark,
    overflowColor,
}: Readonly<{
    index: number;
    isDark: boolean;
    overflowColor: string;
}>) {
    const color = seriesColors[index];
    return color ? color[isDark ? 'dark' : 'light'] : overflowColor;
}
