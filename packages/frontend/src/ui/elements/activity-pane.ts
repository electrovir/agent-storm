import {activityTabStateShape, type ActivityTabState} from '@agent-storm/common';
import {
    PaneMounting,
    updateTabState,
    type PaneDefinition,
    type PaneRenderParams,
} from '@agent-storm/core/frontend';
import {createSizedIcon, LucideAppWindowIcon} from 'vira';
import {findActivityById} from '../../util/activity-route.js';

function renderActivity(params: PaneRenderParams<typeof activityTabStateShape>) {
    return params.context.renderActivityTab({
        paths: params.tabState.activityPaths,
        navigate(paths) {
            params.writeLayout((current) => {
                return updateTabState(current, {
                    tabId: params.tabId,
                    state: {
                        activityPaths: [
                            ...paths,
                        ],
                        /** Another activity may have no sidebar toggle to show its sidebar again. */
                        ...(paths[0] === params.tabState.activityPaths[0]
                            ? {}
                            : {
                                  isSidebarHidden: false,
                              }),
                    } satisfies Partial<ActivityTabState>,
                });
            });
        },
        sidebar: {
            isHidden: params.tabState.isSidebarHidden,
            setHidden(isSidebarHidden) {
                params.writeLayout((current) => {
                    return updateTabState(current, {
                        tabId: params.tabId,
                        state: {
                            isSidebarHidden,
                        } satisfies Partial<ActivityTabState>,
                    });
                });
            },
        },
    });
}

/** A tab showing a whole activity, with its own selection apart from its vertical tab's. */
export const activityPane: PaneDefinition<typeof activityTabStateShape> = {
    id: 'activity',
    tabStateShape: activityTabStateShape,
    label({tabState, context}) {
        return findActivityById(context.activities, tabState.activityPaths[0])?.label || 'Activity';
    },
    newTabEntries() {
        return [];
    },
    icon: createSizedIcon(LucideAppWindowIcon, 14),
    /** The Build activity holds live terminals, which unmounting would tear down. */
    mounting: PaneMounting.OnceDisplayed,
    isAvailable(view) {
        return !view.context.isInActivityTab;
    },
    render: renderActivity,
};
