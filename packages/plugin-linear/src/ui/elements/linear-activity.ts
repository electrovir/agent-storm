import {defineActivity} from '@agent-storm/core/frontend';
import {html} from 'element-vir';
import {linearPluginId} from '../../linear-api.js';
import {linearMemory} from '../../util/linear-memory.js';
import {createLinearState, startLinearPolling} from '../../util/linear-state.js';
import {VirLinearSidebar} from './vir-linear-sidebar.element.js';
import {VirLinearStage} from './vir-linear-stage.element.js';

/** Linear's views in a sidebar, and the selected view's issues beside it. */
export const linearActivity = defineActivity({
    id: linearPluginId,
    label: 'Linear',
    isEnabledByDefault: true,
    createState: createLinearState,
    mobileMenuTitle: 'Linear views',
    sidebar: {
        widthSetting: linearMemory.sidebarWidth,
        render({context, state, route}) {
            return html`
                <${VirLinearSidebar.assign({
                    context,
                    route,
                    linearState: state,
                    activeViewId: route.subPaths[0],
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
    findRestoredSubPaths({context, state}) {
        const viewId = context.uiLayout.readRemembered(linearMemory.selectedView).find((id) => {
            return state.views.value?.some((view) => view.id === id);
        });
        return viewId
            ? [
                  viewId,
              ]
            : undefined;
    },
    findRedirect({subPaths}) {
        return subPaths.length > 2 ? [] : undefined;
    },
    findTitle({state, subPaths}) {
        return subPaths[1] || state.views.value?.find((view) => view.id === subPaths[0])?.name;
    },
    startWithApp({state}) {
        return startLinearPolling(state);
    },
});
