import {
    defineActivity,
    noPaneAttentions,
    paneAttentionPriority,
    ScreenSize,
} from '@agent-storm/core/frontend';
import {html} from 'element-vir';
import {botsPluginId, isBotsScope, type BotRepo} from '../../bots-api.js';
import {botsMemory} from '../../util/bots-memory.js';
import {createBotsState, startBotsState} from '../../util/bots-state.js';
import {findSelectedBotsTarget} from '../../util/bots-targets.js';
import {VirBotsSidebar} from './vir-bots-sidebar.element.js';
import {VirBotsStage} from './vir-bots-stage.element.js';

const restoredPathsByRepos = new WeakMap<
    ReadonlyArray<Readonly<BotRepo>>,
    Readonly<{
        rememberedIds: ReadonlyArray<string>;
        subPaths: ReadonlyArray<string> | undefined;
    }>
>();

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
        const repos = state.snapshot.value.state?.repos;
        if (!repos?.length) {
            return undefined;
        }
        const rememberedIds = context.uiLayout.readRemembered(botsMemory.selectedTarget);
        const cached = restoredPathsByRepos.get(repos);
        if (
            cached?.rememberedIds.length === rememberedIds.length &&
            rememberedIds.every((id, index) => id === cached.rememberedIds[index])
        ) {
            return cached.subPaths;
        }
        const rememberedId = rememberedIds.find((selectedId) => {
            return findSelectedBotsTarget({
                repos,
                selectedId,
            });
        });
        const subPaths = rememberedId
            ? Object.freeze([
                  rememberedId,
              ])
            : undefined;
        restoredPathsByRepos.set(repos, {
            rememberedIds,
            subPaths,
        });
        return subPaths;
    },
    startWithApp({state, services}) {
        return startBotsState({
            state,
            services,
        });
    },
});
