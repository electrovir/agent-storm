import {parsePaneGroupKey, type UiLayout} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {filterMap, getObjectTypedKeys, getObjectTypedValues} from '@augment-vir/common';
import {
    createColoredIcon,
    createSizedIcon,
    LucideCircleIcon,
    LucideMessageCircleQuestionMarkIcon,
    viraThemeByKeys,
    type ViraIconSvg,
} from 'vira';
import {resolvePaneTabState} from './pane-layout.js';
import {
    PaneAttention,
    paneAttentionPriority,
    type AnyPaneDefinition,
    type AppContext,
} from './plugin-api.js';
import {indexContributionsById} from './plugin-registry.js';

export const paneAttentionDisplays: Record<
    PaneAttention,
    {
        icon: ViraIconSvg;
        label: string;
    }
> = {
    [PaneAttention.Question]: {
        label: 'Question',
        icon: createColoredIcon(createSizedIcon(LucideMessageCircleQuestionMarkIcon, 14), {
            'vira-icon-stroke-color': viraThemeByKeys.yellow.foreground.header.foreground.value,
        }),
    },
    [PaneAttention.NewReply]: {
        label: 'New reply',
        icon: createColoredIcon(createSizedIcon(LucideCircleIcon, 10), {
            'vira-icon-stroke-color': viraThemeByKeys.blue.foreground.body.foreground.value,
            'vira-icon-fill-color': viraThemeByKeys.blue.foreground.body.foreground.value,
        }),
    },
};

type SavedTabLayouts = Readonly<UiLayout['tabLayouts']>;
type SavedPaneTabs = Readonly<SavedTabLayouts[string]['tabs']>;
const paneAttentionReadersByList = new WeakMap<
    AppContext['panes'],
    ReturnType<typeof createPaneAttentionGroupReader>
>();

function createTabAttentionSource(
    tab: Readonly<SavedPaneTabs[string]>,
    pane: Readonly<AnyPaneDefinition>,
) {
    return {
        pane,
        tabState: resolvePaneTabState({
            tabStateShape: pane.tabStateShape,
            tab,
        }),
    };
}

function createPaneAttentionGroupReader(panes: AppContext['panes']) {
    if (!panes.some((pane) => 'findAttention' in pane)) {
        return false;
    }
    const sourcesByTab = new WeakMap<
        Readonly<SavedPaneTabs[string]>,
        ReturnType<typeof createTabAttentionSource> | false
    >();
    const groupsByTabs = new WeakMap<
        SavedPaneTabs,
        Readonly<{
            key: string;
            scope: ReturnType<typeof parsePaneGroupKey>['scope'];
            sources: ReturnType<typeof collectTabAttentionSources>;
        }>
    >();
    let panesById: ReadonlyMap<AnyPaneDefinition['id'], AnyPaneDefinition> | undefined;

    function collectTabAttentionSources(tabs: SavedPaneTabs) {
        const sources = [];
        for (const tab of getObjectTypedValues(tabs)) {
            let source = sourcesByTab.get(tab);
            if (source == undefined) {
                panesById ||= indexContributionsById(panes);
                const pane = panesById.get(tab.kind);
                source = pane?.findAttention ? createTabAttentionSource(tab, pane) : false;
                sourcesByTab.set(tab, source);
            }
            if (source) {
                sources.push(source);
            }
        }
        return sources;
    }

    function collectGroups(tabLayouts: SavedTabLayouts) {
        const groups = [];
        for (const key of getObjectTypedKeys(tabLayouts)) {
            const tabs = tabLayouts[key]?.tabs;
            if (!tabs) {
                continue;
            }
            const cached = groupsByTabs.get(tabs);
            const sources = cached?.sources || collectTabAttentionSources(tabs);
            const group =
                cached?.key === key
                    ? cached
                    : {
                          key,
                          scope: sources.length ? parsePaneGroupKey(key).scope : undefined,
                          sources,
                      };
            if (group !== cached) {
                groupsByTabs.set(tabs, group);
            }
            if (sources.length) {
                groups.push(group);
            }
        }
        return groups;
    }

    const groupsByLayout = new WeakMap<SavedTabLayouts, ReturnType<typeof collectGroups>>();
    return (tabLayouts: SavedTabLayouts) => {
        const cached = groupsByLayout.get(tabLayouts);
        if (cached) {
            return cached;
        }
        const groups = collectGroups(tabLayouts);
        groupsByLayout.set(tabLayouts, groups);
        return groups;
    };
}

const paneAttentionOrder = paneAttentionPriority.map((attention, index) => {
    return {
        attention,
        laterAttentions: paneAttentionPriority.slice(index + 1),
    };
});

export function groupPaneAttentionScopes(
    context: Readonly<AppContext>,
    includeScope?: (scope: string | undefined) => boolean,
) {
    const tabLayouts = context.uiLayout.value.layout?.tabLayouts;
    if (!tabLayouts) {
        return undefined;
    }
    const panes = context.panes;
    const cachedReader = paneAttentionReadersByList.get(panes);
    const readGroups = cachedReader ?? createPaneAttentionGroupReader(panes);
    if (cachedReader == undefined) {
        paneAttentionReadersByList.set(panes, readGroups);
    }
    if (!readGroups) {
        return undefined;
    }
    const groups = readGroups(tabLayouts);
    /** Stays undefined while no pane reports attention, so most renders allocate no sets. */
    let scopesByAttention: Map<PaneAttention, Set<(typeof groups)[number]['scope']>> | undefined;
    for (const {scope, sources} of groups) {
        if (includeScope && !includeScope(scope)) {
            continue;
        }
        for (const {pane, tabState} of sources) {
            const attention = pane.findAttention?.({
                tabState,
                context,
            });
            if (attention) {
                scopesByAttention ||= new Map();
                const scopes = scopesByAttention.get(attention);
                if (scopes) {
                    scopes.add(scope);
                } else {
                    scopesByAttention.set(
                        attention,
                        new Set([
                            scope,
                        ]),
                    );
                }
            }
        }
    }
    if (!scopesByAttention) {
        return undefined;
    }
    return filterMap(
        paneAttentionOrder,
        ({attention, laterAttentions}) => {
            const scopes = scopesByAttention.get(attention);
            return (
                scopes && {
                    attention,
                    scopes,
                    laterScopes:
                        scopesByAttention.size > 1 && laterAttentions.length
                            ? filterMap(
                                  laterAttentions,
                                  (laterAttention) => scopesByAttention.get(laterAttention),
                                  check.isDefined,
                              )
                            : undefined,
                }
            );
        },
        check.isDefined,
    );
}
