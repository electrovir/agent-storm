import {
    defineActivity,
    noPaneAttentions,
    paneAttentionPriority,
    ScreenSize,
} from '@agent-storm/core/frontend';
import {html} from 'element-vir';
import {botsPluginId, isBotsScope} from '../../bots-api.js';
import {botsMemory} from '../../util/bots-memory.js';
import {createBotsState, startBotsState} from '../../util/bots-state.js';
import {findSelectedBotsTarget} from '../../util/bots-targets.js';
import {VirBotsSidebar} from './vir-bots-sidebar.element.js';
import {VirBotsStage} from './vir-bots-stage.element.js';

/** The bots each repo lists in its `.agent-storm/agent-storm.config` file. */
export const botsActivity = defineActivity({
    id: botsPluginId,
    label: 'Bots',
    isEnabledByDefault: true,
    createState: createBotsState,
    mobileMenuTitle: 'Bots',
    sidebar: {
        widthSetting: botsMemory.sidebarWidth,
        render({context, state, route}) {
            return html`
                <${VirBotsSidebar.assign({
                    context,
                    snapshot: state.snapshot.value,
                    route,
                    mobileModal: context.screenSize === ScreenSize.Mobile,
                })}></${VirBotsSidebar}>
            `;
        },
    },
    isKeptMounted: true,
    render({context, state, route, isShown}) {
        return html`
            <${VirBotsStage.assign({
                context,
                snapshot: state.snapshot.value,
                route,
                isShown,
            })}></${VirBotsStage}>
        `;
    },
    findShownPaneAttentions(scope) {
        return isBotsScope(scope) ? paneAttentionPriority : noPaneAttentions;
    },
    /** The questions waiting on the user. */
    findCount({state}) {
        return state.snapshot.value.state?.questions.length || undefined;
    },
    findRestoredSubPaths({context, state}) {
        const repos = state.snapshot.value.state?.repos || [];
        const rememberedId = context.uiLayout
            .readRemembered(botsMemory.selectedTarget)
            .find((selectedId) => {
                return findSelectedBotsTarget({
                    repos,
                    selectedId,
                });
            });
        return rememberedId
            ? [
                  rememberedId,
              ]
            : undefined;
    },
    startWithApp({state, services}) {
        return startBotsState({
            state,
            services,
        });
    },
});
