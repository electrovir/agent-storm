import {type PlanLimits, type PlanLimitWindow} from '@agent-storm/plugin-usage/src/usage-api.js';
import {type SelectFrom} from '@augment-vir/common';

/** The full window that resets last, when any window is full. */
export function findSpentPlanWindow(windows: ReadonlyArray<PlanLimitWindow>) {
    return windows
        .filter(({usedPercent}) => usedPercent >= 100)
        .toSorted((first, second) => (second.resetsAt ?? 0) - (first.resetsAt ?? 0))[0];
}

/**
 * When a login spent by `windows` resets, or `undefined` when it isn't spent. A reading that can't
 * tell keeps `previousReset`.
 */
export function resolvePlanLimit(
    {windows, problem}: Readonly<SelectFrom<PlanLimits, {windows: true; problem: true}>>,
    previousReset: number | null | undefined,
) {
    if (problem || !windows.length) {
        return previousReset;
    }
    const spent = findSpentPlanWindow(windows);
    if (!spent) {
        return undefined;
    }
    return spent.resetsAt && spent.resetsAt > Date.now() ? spent.resetsAt : previousReset;
}
