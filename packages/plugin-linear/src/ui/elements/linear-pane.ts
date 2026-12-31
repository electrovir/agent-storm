import {activityTabStateShape, type ActivityTabState} from '@agent-storm/common';
import {
    isActivityEnabled,
    PaneMounting,
    updateTabState,
    type AppContext,
    type PaneDefinition,
} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {css, html} from 'element-vir';
import {createSizedIcon, LucideTicketIcon, viraThemeByKeys} from 'vira';
import {linearPluginId} from '../../linear-api.js';
import {ensurePullRequestIssue, findAllTeamKeys, findLinearState} from '../../util/linear-state.js';
import {findTicketIds} from '../../util/ticket-ids.js';
import {findRestoredListSegment, linearActivity} from './linear-activity.js';

/**
 * The first ticket id the folder's name or branch names, else the issue Linear links to the
 * folder's PR, once Linear's team keys are known. Starts looking up the PR's issue when it has to,
 * and returns undefined until that lookup lands.
 */
function findFolderTicketId({context, folder}: Readonly<{context: AppContext; folder: string}>) {
    const folderInfo = context.folderData.value.folderInfo.get(folder);
    const linearState = findLinearState(context);
    const teamKeys = linearState ? findAllTeamKeys(linearState) : [];
    if (!folderInfo || !linearState || !teamKeys.length) {
        return undefined;
    }
    const namedTicketId = findTicketIds({
        names: [
            folderInfo.name,
            folderInfo.branch,
        ].filter(check.isTruthy),
        teamKeys,
    })[0];
    if (namedTicketId || !folderInfo.prUrl) {
        return namedTicketId;
    }
    void ensurePullRequestIssue({
        state: linearState,
        url: folderInfo.prUrl,
    });
    return linearState.pullRequestIssues.value[folderInfo.prUrl]?.identifier || undefined;
}

/** The Linear activity in a folder's tab, with its own selection, opened at the folder's ticket. */
export const linearPane: PaneDefinition<typeof activityTabStateShape> = {
    id: linearPluginId,
    tabStateShape: activityTabStateShape,
    label({tabState}) {
        return tabState.activityPaths[2] || 'Linear';
    },
    newTabEntries() {
        return [
            {
                label: 'Linear',
                state: undefined,
            },
        ];
    },
    icon: createSizedIcon(LucideTicketIcon, 14),
    /** Stays mounted once shown so its scroll position and loaded lists survive switching tabs. */
    mounting: PaneMounting.OnceDisplayed,
    isAvailable() {
        return true;
    },
    render(params) {
        /** A turned off activity's route redirects to another activity, taking over this tab. */
        if (!isActivityEnabled(params.context, linearActivity)) {
            return html`
                <span
                    style=${css`
                        padding: 32px 16px;
                        text-align: center;
                        color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
                    `}
                >
                    Turn on the Linear tab to use Linear tabs.
                </span>
            `;
        }
        return params.context.renderActivityTab({
            /** Until the tab navigates, it follows the folder's ticket as Linear's team keys load. */
            paths: params.tabState.activityPaths[0]
                ? params.tabState.activityPaths
                : [
                      linearPluginId,
                      findRestoredListSegment(params.context),
                      findFolderTicketId({
                          context: params.context,
                          folder: params.folder,
                      }),
                  ].filter(check.isTruthy),
            navigate(paths) {
                params.writeLayout((current) => {
                    return updateTabState(current, {
                        tabId: params.tabId,
                        state: {
                            activityPaths: [
                                ...paths,
                            ],
                        } satisfies Partial<ActivityTabState>,
                    });
                });
            },
        });
    },
};
