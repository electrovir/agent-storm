import {
    isActivityEnabled,
    type AnyActivityDefinition,
    type AppContext,
} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {filterMap, getOrSetFromMap, type SelectFrom} from '@augment-vir/common';

const emptyPendingActivityIds: ReadonlySet<string> = new Set();
const pendingActivityIdsByList = new WeakMap<ReadonlyArray<string>, ReadonlySet<string>>();

export function getPendingActivityIdSet(pendingActivityIds: ReadonlyArray<string>) {
    return pendingActivityIds.length
        ? getOrSetFromMap(pendingActivityIdsByList, pendingActivityIds, () => {
              return new Set(pendingActivityIds);
          })
        : emptyPendingActivityIds;
}

/** One pass that stops at the second enabled activity, so it skips a `findLastIndex` scan. */
function findOnlyEnabledIndex<Activity>(
    activities: ReadonlyArray<Activity>,
    isEnabled: (activity: Activity) => boolean,
) {
    let onlyEnabledIndex = -1;
    const hasMultiple = activities.some((activity, index) => {
        if (!isEnabled(activity)) {
            return false;
        } else if (onlyEnabledIndex >= 0) {
            return true;
        }
        onlyEnabledIndex = index;
        return false;
    });
    return hasMultiple ? -1 : onlyEnabledIndex;
}

/**
 * Each of `activities` that the user can show or hide, in the given order. A pending plugin's
 * activities are stand-ins, so they are left out. `isLastEnabled` marks the only one still shown,
 * which can't be hidden because the app would have nothing to show.
 */
export function listActivityToggles({
    context,
    activities,
}: Readonly<{
    context: SelectFrom<AppContext, {uiLayout: true; plugins: true}>;
    activities: ReadonlyArray<AnyActivityDefinition>;
}>) {
    const pendingActivityIds = getPendingActivityIdSet(context.plugins.value.pendingActivityIds);
    const toggles = filterMap(
        activities,
        (activity) => {
            return pendingActivityIds.has(activity.id)
                ? undefined
                : {
                      activity,
                      isEnabled: isActivityEnabled(context, activity),
                      isLastEnabled: false,
                  };
        },
        check.isDefined,
    );
    const onlyEnabledIndex = findOnlyEnabledIndex(toggles, (toggle) => toggle.isEnabled);
    const onlyEnabled = toggles[onlyEnabledIndex];
    return onlyEnabled
        ? toggles.with(onlyEnabledIndex, {
              ...onlyEnabled,
              isLastEnabled: true,
          })
        : toggles;
}

/** Shows or hides one activity's main tab, keeping every other activity's setting. */
export function setActivityEnabled({
    context,
    activity,
    isEnabled,
}: Readonly<{
    context: SelectFrom<AppContext, {uiLayout: true; plugins: true}>;
    activity: Readonly<SelectFrom<AnyActivityDefinition, {id: true}>>;
    isEnabled: boolean;
}>) {
    if (!isEnabled) {
        const activities = context.plugins.value.contributions.activities;
        const pendingActivityIds = getPendingActivityIdSet(
            context.plugins.value.pendingActivityIds,
        );
        const onlyEnabledIndex = findOnlyEnabledIndex(activities, (candidate) => {
            return !pendingActivityIds.has(candidate.id) && isActivityEnabled(context, candidate);
        });
        if (activities[onlyEnabledIndex]?.id === activity.id) {
            return;
        }
    }
    context.uiLayout.setActivityBar({
        enabledActivities: {
            ...context.uiLayout.value.layout?.enabledActivities,
            [activity.id]: isEnabled,
        },
    });
}
