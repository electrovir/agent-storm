import {
    isActivityEnabled,
    type AnyActivityDefinition,
    type AppContext,
} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {filterMap, getOrSetFromMap} from '@augment-vir/common';

const emptyPendingActivityIds: ReadonlySet<string> = new Set();
const pendingActivityIdsByList = new WeakMap<ReadonlyArray<string>, ReadonlySet<string>>();

export function getPendingActivityIdSet(pendingActivityIds: ReadonlyArray<string>) {
    return pendingActivityIds.length
        ? getOrSetFromMap(pendingActivityIdsByList, pendingActivityIds, () => {
              return new Set(pendingActivityIds);
          })
        : emptyPendingActivityIds;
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
    context: Pick<AppContext, 'uiLayout' | 'plugins'>;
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
    const firstEnabledIndex = toggles.findIndex((toggle) => toggle.isEnabled);
    const firstEnabled = toggles[firstEnabledIndex];
    return firstEnabled && firstEnabledIndex === toggles.findLastIndex((toggle) => toggle.isEnabled)
        ? toggles.with(firstEnabledIndex, {
              ...firstEnabled,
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
    context: Pick<AppContext, 'uiLayout' | 'plugins'>;
    activity: Readonly<Pick<AnyActivityDefinition, 'id'>>;
    isEnabled: boolean;
}>) {
    if (
        !isEnabled &&
        listActivityToggles({
            context,
            activities: context.plugins.value.contributions.activities,
        }).some((toggle) => toggle.isLastEnabled && toggle.activity.id === activity.id)
    ) {
        return;
    }
    context.uiLayout.setActivityBar({
        enabledActivities: {
            ...context.uiLayout.value.layout?.enabledActivities,
            [activity.id]: isEnabled,
        },
    });
}
