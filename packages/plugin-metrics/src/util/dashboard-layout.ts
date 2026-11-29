import {dashboardColumnCount, type PanelLayout} from '../metrics-api.js';

function isOverlapping({
    first,
    second,
}: Readonly<{
    first: Readonly<PanelLayout>;
    second: Readonly<PanelLayout>;
}>) {
    return (
        first.x < second.x + second.width &&
        second.x < first.x + first.width &&
        first.y < second.y + second.height &&
        second.y < first.y + first.height
    );
}

/**
 * A place for a new panel: right of the last of `layouts` when it fits there without overlapping
 * any of them, else at the start of a new row below them all.
 */
export function findOpenLayout({
    layouts,
    width,
    height,
}: Readonly<{
    layouts: ReadonlyArray<Readonly<PanelLayout>>;
    width: number;
    height: number;
}>) {
    const last = layouts.at(-1);
    const besideLast = last && {
        x: last.x + last.width,
        y: last.y,
        width,
        height,
    };
    return besideLast &&
        besideLast.x + width <= dashboardColumnCount &&
        !layouts.some((layout) => {
            return isOverlapping({
                first: layout,
                second: besideLast,
            });
        })
        ? besideLast
        : {
              x: 0,
              y: Math.max(0, ...layouts.map((layout) => layout.y + layout.height)),
              width,
              height,
          };
}
