import {type PaneTab, type TabState} from '@agent-storm/common';
import {getObjectTypedKeys, getOrSetFromMap, setOwnValue} from '@augment-vir/common';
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
    const defaults: Readonly<TabState> = tabStateShape.default;
    const defaultKeys = getObjectTypedKeys(defaults);
    /** `checkValidShape` keeps the compiled checker on the partial shape. */
    const ownValueShape =
        tabState && defaultKeys.length
            ? getOrSetFromMap(partialTabStateShapes, tabStateShape, () => {
                  return partialShape(tabStateShape);
              })
            : undefined;
    const resolved: TabState = {};
    defaultKeys.forEach((key) => {
        const value = tabState?.[key];
        const isValid =
            value !== undefined &&
            ownValueShape &&
            checkValidShape(
                {
                    [key]: value,
                },
                ownValueShape,
            );
        setOwnValue(resolved, key, isValid ? value : defaults[key]);
    });
    return resolved satisfies TabState as TabStateShape['runtimeType'];
}

export function resolvePaneTabState<const TabStateShape extends Shape>({
    tab,
    tabStateShape,
}: Readonly<{tab: Readonly<PaneTab>; tabStateShape: TabStateShape}>) {
    const states = resolvedTabStatesByShape.get(tabStateShape);
    const cached = states?.get(tab);
    if (cached) {
        return cached satisfies TabState as TabStateShape['runtimeType'];
    }
    const resolved = resolveTabState({
        tabStateShape,
        tabState: tab.state,
    });
    if (states) {
        states.set(tab, resolved);
    } else {
        resolvedTabStatesByShape.set(
            tabStateShape,
            new WeakMap([
                [
                    tab,
                    resolved,
                ],
            ]),
        );
    }
    return resolved;
}

function trimUnusedLanes<Lanes extends ReadonlyArray<string | undefined>>(lanes: Lanes) {
    const usedLength = lanes.findLastIndex((key) => key != undefined) + 1;
    return usedLength === lanes.length ? lanes : lanes.slice(0, usedLength);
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
    const keptKeys = new Set<string>();
    const keptLanes = lanes.map((key) => {
        if (key != undefined && activeKeys.has(key)) {
            keptKeys.add(key);
            return key;
        }
        return undefined;
    });
    if (keptKeys.size === activeKeys.size) {
        return trimUnusedLanes(keptLanes);
    }
    const newKeys = keys.filter((key) => !keptKeys.has(key)).values();
    const firstKey = newKeys.next();
    if (firstKey.done) {
        return trimUnusedLanes(keptLanes);
    }

    /** `indexOf` skips sparse holes. Later keys can fill those holes as `Array.from` visits them. */
    const firstOpenLane = keptLanes.indexOf(undefined);
    const filledLanes = Array.from(keptLanes, (key, index) => {
        return index === firstOpenLane ? firstKey.value : key || newKeys.next().value;
    });
    if (firstOpenLane === -1) {
        return [
            ...filledLanes,
            firstKey.value,
            ...newKeys,
        ];
    }
    const nextKey = newKeys.next();
    return nextKey.done
        ? trimUnusedLanes(filledLanes)
        : [
              ...filledLanes,
              nextKey.value,
              ...newKeys,
          ];
}
