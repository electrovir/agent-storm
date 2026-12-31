import {type AppContext, defineActivity} from '@agent-storm/core/frontend';
import {type SelectFrom} from '@augment-vir/common';
import {html} from 'element-vir';
import {LinearListKind, linearPluginId} from '../../linear-api.js';
import {linearMemory} from '../../util/linear-memory.js';
import {
    findListName,
    inboxSegment,
    parseListSegment,
    toListSegment,
} from '../../util/linear-routes.js';
import {
    createLinearState,
    findActiveWorkspace,
    startLinearPolling,
} from '../../util/linear-state.js';
import {VirLinearSidebar} from './vir-linear-sidebar.element.js';
import {VirLinearStage} from './vir-linear-stage.element.js';

/** The last selected list's or inbox's route segment, else My issues'. */
export function findRestoredListSegment(
    context: Readonly<SelectFrom<AppContext, {uiLayout: true}>>,
) {
    return (
        context.uiLayout.findRemembered(linearMemory.selectedPage, (segment) => {
            return segment === inboxSegment || parseListSegment(segment) ? segment : undefined;
        }) ||
        toListSegment({
            kind: LinearListKind.MyIssues,
            id: '',
        })
    );
}

/** Linear's inbox, teams, projects, and views in a sidebar, and the selected page beside it. */
export const linearActivity = defineActivity({
    id: linearPluginId,
    label: 'Linear',
    isEnabledByDefault: true,
    createState: createLinearState,
    mobileMenuTitle: 'Linear',
    sidebar: {
        widthSetting: linearMemory.sidebarWidth,
        render({context, state, route}) {
            return html`
                <${VirLinearSidebar.assign({
                    context,
                    route,
                    linearState: state,
                    activeSegment: route.subPaths[0],
                })}></${VirLinearSidebar}>
            `;
        },
    },
    isKeptMounted: false,
    render({context, state, route}) {
        return html`
            <${VirLinearStage.assign({
                context,
                linearState: state,
                subPaths: route.subPaths,
                navigate: route.navigate,
            })}></${VirLinearStage}>
        `;
    },
    findRestoredSubPaths({context}) {
        return [
            findRestoredListSegment(context),
        ];
    },
    findRedirect({subPaths}) {
        return subPaths.length > 2 ? [] : undefined;
    },
    findTitle({state, subPaths}) {
        if (subPaths[1]) {
            return subPaths[1];
        } else if (subPaths[0] === inboxSegment) {
            return 'Inbox';
        }
        const source = parseListSegment(subPaths[0]);
        return source
            ? findListName({
                  source,
                  workspace: findActiveWorkspace(state),
              })
            : undefined;
    },
    startWithApp({state}) {
        return startLinearPolling(state);
    },
});
