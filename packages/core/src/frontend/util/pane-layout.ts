import {type PaneTab, type TabState} from '@agent-storm/common';
import {getObjectTypedEntries, getOrSetFromMap, typedObjectFromEntries} from '@augment-vir/common';
import {checkValidShape, partialShape, type Shape} from 'object-shape-tester';

const partialTabStateShapes = new WeakMap<Shape, Shape>();
const resolvedTabStatesByShape = new WeakMap<Shape, WeakMap<Readonly<PaneTab>, TabState>>();

/**
 * A tab's stored state read through its pane's shape. Each key the tab hasn't set, or set to a
 * value the shape doesn't accept, is the shape's default. Keys the shape doesn't have are dropped.
 */
export function resolveTabState<const TabStateShape extends Shape>({
    tabStateShape,
    tabState,
}: Readonly<{
    tabStateShape: TabStateShape;
    tabState: Readonly<TabState> | undefined;
}>) {
    /** `checkValidShape` keeps the compiled checker on the partial shape. */
    const ownValueShape = getOrSetFromMap(partialTabStateShapes, tabStateShape, () => {
        return partialShape(tabStateShape);
    });
    const defaults: Readonly<TabState> = tabStateShape.default;
    return typedObjectFromEntries(
        getObjectTypedEntries(defaults).map(
            ([
                key,
                defaultValue,
            ]) => {
                const value = tabState?.[key];
                const isValid =
                    value !== undefined &&
                    checkValidShape(
                        {
                            [key]: value,
                        },
                        ownValueShape,
                    );
                return [
                    key,
                    isValid ? value : defaultValue,
                ];
            },
        ),
    ) satisfies TabState as TabStateShape['runtimeType'];
}

export function resolvePaneTabState<const TabStateShape extends Shape>({
    tab,
    tabStateShape,
}: Readonly<{tab: Readonly<PaneTab>; tabStateShape: TabStateShape}>) {
    const states = getOrSetFromMap(resolvedTabStatesByShape, tabStateShape, () => new WeakMap());
    return getOrSetFromMap(states, tab, () => {
        return resolveTabState({
            tabStateShape,
            tabState: tab.state,
        });
    }) satisfies TabState as TabStateShape['runtimeType'];
}

/**
 * Gives each key a fixed index for as long as it stays in `keys`. A new key takes the first index
 * no key holds, and the result is trimmed after its last key.
 */
export function placeInLanes({
    lanes,
    keys,
}: Readonly<{
    lanes: ReadonlyArray<string | undefined>;
    keys: ReadonlyArray<string>;
}>) {
    const activeKeys = new Set(keys);
    const keptLanes = lanes.map((key) => {
        return key != undefined && activeKeys.has(key) ? key : undefined;
    });
    const keptKeys = new Set(keptLanes);
    const newKeys = keys.filter((key) => !keptKeys.has(key)).values();
    const firstKey = newKeys.next();
    if (firstKey.done) {
        return keptLanes.slice(0, keptLanes.findLastIndex((key) => key != undefined) + 1);
    }

    /** `indexOf` skips sparse holes. The first insertion makes them available to later keys. */
    const firstOpenLane = keptLanes.indexOf(undefined);
    const lanesWithFirstKey =
        firstOpenLane === -1
            ? [
                  ...keptLanes,
                  firstKey.value,
              ]
            : keptLanes.with(firstOpenLane, firstKey.value);
    const filledLanes = lanesWithFirstKey.map((key) => key ?? newKeys.next().value);
    const remainingKeys = [...newKeys];
    return remainingKeys.length
        ? filledLanes.concat(remainingKeys)
        : filledLanes.slice(0, filledLanes.findLastIndex((key) => key != undefined) + 1);
}
