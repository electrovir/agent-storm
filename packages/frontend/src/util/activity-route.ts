import {
    indexContributionsById,
    isActivityEnabled,
    type AnyActivityDefinition,
    type AppContext,
} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {filterMap, getOrSetFromMap} from '@augment-vir/common';

const indexesByActivityList = new WeakMap<
    ReadonlyArray<AnyActivityDefinition>,
    Readonly<{
        byId: ReadonlyMap<string, AnyActivityDefinition>;
        orders: WeakMap<ReadonlyArray<string>, ReadonlyArray<AnyActivityDefinition>>;
    }>
>();

function getActivityListIndex(activities: ReadonlyArray<AnyActivityDefinition>) {
    return getOrSetFromMap(indexesByActivityList, activities, () => {
        return {
            byId: indexContributionsById(activities),
            orders: new WeakMap(),
        };
    });
}

export function findActivityById(
    activities: ReadonlyArray<AnyActivityDefinition>,
    id: string | undefined,
) {
    return id == undefined ? undefined : getActivityListIndex(activities).byId.get(id);
}

/** Every main tab, in the stored order: listed tabs first, then the rest in their default order. */
export function orderMainTabs(
    storedOrder: ReadonlyArray<string> | undefined,
    activities: ReadonlyArray<AnyActivityDefinition>,
) {
    if (!storedOrder?.length) {
        return activities;
    }
    const {byId, orders} = getActivityListIndex(activities);
    return getOrSetFromMap(orders, storedOrder, () => {
        const listed = new Set(filterMap(storedOrder, (id) => byId.get(id), check.isDefined));
        return [
            ...listed,
            ...activities.filter((activity) => !listed.has(activity)),
        ];
    });
}

/** The first enabled main tab, in the order the user arranged the tabs. */
function findFirstEnabledActivity(context: AppContext) {
    return orderMainTabs(context.uiLayout.value.layout?.mainTabOrder, context.activities).find(
        (entry) => isActivityEnabled(context, entry),
    );
}

/**
 * Which activity `paths` select, and where to go instead (`redirect`): the first enabled main tab
 * when this one is turned off, the activity's own redirect when its segments can't be valid, or its
 * remembered selection when it has nothing selected. `activity` is undefined when no activity has
 * the first segment as its id, which redirects to the first enabled main tab once the plugin list
 * and the layout have loaded, since the missing activity may be a plugin's that isn't listed yet.
 */
export function resolveActivityRoute({
    paths,
    context,
}: Readonly<{
    paths: ReadonlyArray<string>;
    context: AppContext;
}>) {
    const activity = findActivityById(context.activities, paths[0]);
    if (!activity) {
        const fallback = findFirstEnabledActivity(context) || context.activities[0];
        return {
            activity: undefined,
            subPaths: [],
            state: undefined,
            redirect:
                fallback && !context.plugins.value.isLoading && context.uiLayout.value.layout
                    ? {
                          paths: [
                              fallback.id,
                          ],
                          replace: true,
                      }
                    : undefined,
        };
    }
    const subPaths = paths.slice(1);
    const state = context.activityStates[activity.id];
    /** No activity counts as turned off until the layout holding the setting loads. */
    const enabledFallback =
        context.uiLayout.value.layout && !isActivityEnabled(context, activity)
            ? findFirstEnabledActivity(context)
            : undefined;
    const invalidRedirect =
        !enabledFallback &&
        activity.findRedirect?.({
            context,
            state,
            subPaths,
        });
    const restoredSubPaths =
        enabledFallback || invalidRedirect || subPaths.length
            ? undefined
            : activity.findRestoredSubPaths?.({
                  context,
                  state,
              });

    const redirect = enabledFallback
        ? {
              paths: [
                  enabledFallback.id,
              ],
              replace: true,
          }
        : invalidRedirect
          ? {
                paths: [
                    activity.id,
                    ...invalidRedirect,
                ],
                replace: true,
            }
          : restoredSubPaths && {
                paths: [
                    activity.id,
                    ...restoredSubPaths,
                ],
                replace: true,
            };

    return {
        activity,
        subPaths,
        state,
        redirect,
    };
}
