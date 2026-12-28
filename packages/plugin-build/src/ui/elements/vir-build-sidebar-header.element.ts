import {SidebarGrouping, SidebarSorting} from '@agent-storm/common';
import {
    defineAppElement,
    isAdminLoggedIn,
    sidebarSortingLabels,
    sidebarTooltipOptions,
    VirSidebarOptionsMenu,
    VirSidebarSearch,
} from '@agent-storm/core/frontend';
import {getObjectTypedKeys} from '@augment-vir/common';
import {css, defineElementEvent, html, listen, nothing} from 'element-vir';
import {
    createSizedIcon,
    LucideCheckIcon,
    LucideListFilterIcon,
    LucidePlusIcon,
    renderMenuItemEntries,
    tooltip,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraMenuTrigger,
    ViraSize,
    viraThemeByKeys,
    type ViraThemeClient,
} from 'vira';

/** Paired with `ViraSize.Large` so mobile tap targets land near Apple's recommended 44px. */
const mobileButtonIconSize = 24;
const mobilePlusIcon = createSizedIcon(LucidePlusIcon, mobileButtonIconSize);
const mobileFilterIcon = createSizedIcon(LucideListFilterIcon, mobileButtonIconSize);

/** In the order the filter menu lists them. */
const sidebarGroupingLabels: Readonly<Record<SidebarGrouping, string>> = {
    [SidebarGrouping.Manual]: 'Group Manually',
    [SidebarGrouping.Parent]: 'Group by Parent',
    [SidebarGrouping.Off]: 'Groups Off',
};

/**
 * The Build sidebar's top bar: search, add-folder button, and the filter and options menus. The
 * search's and options menu's events bubble out of it unchanged.
 */
export const VirBuildSidebarHeader = defineAppElement<{
    mobileModal: boolean;
    searchQuery: string;
    /** Whether Enter in the search input has a row to open. */
    hasSearchResult: boolean;
    sidebarSorting: SidebarSorting | undefined;
    sortFolders: boolean | undefined;
    sidebarGrouping: SidebarGrouping | undefined;
    onlyShowRecent: boolean | undefined;
    showHidden: boolean;
    themeClient: Readonly<ViraThemeClient>;
}>()({
    tagName: 'vir-build-sidebar-header',
    events: {
        addFolderRequest: defineElementEvent<void>(),
        sortingSelect: defineElementEvent<SidebarSorting>(),
        sortFoldersChange: defineElementEvent<boolean>(),
        groupingSelect: defineElementEvent<SidebarGrouping>(),
        hideInactiveChange: defineElementEvent<boolean>(),
        showHiddenChange: defineElementEvent<boolean>(),
        archivedThreadsRequest: defineElementEvent<void>(),
    },
    hostClasses: {
        'vir-build-sidebar-header-mobile'({inputs}) {
            return inputs.mobileModal;
        },
    },
    styles({hostClasses}) {
        return css`
            :host {
                display: flex;
                flex-shrink: 0;
                align-items: center;
                justify-content: space-between;
                padding: 8px 5px;
                border-bottom: 1px solid
                    ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
                gap: 6px;
            }

            .header-actions {
                display: flex;
                flex-grow: 1;
                justify-content: flex-end;
                min-width: 0;
                gap: 6px;
                align-items: center;
            }

            .menu-divider {
                border: none;
                border-top: 1px solid
                    ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
                margin: 4px 0;
                width: 100%;
            }

            ${hostClasses['vir-build-sidebar-header-mobile'].selector} {
                padding: 12px 16px;

                & .header-actions {
                    gap: 10px;
                }
            }
        `;
    },
    render({inputs, dispatch, events}) {
        const buttonSize = inputs.mobileModal ? ViraSize.Large : ViraSize.Small;
        const selectedSorting = inputs.sidebarSorting || SidebarSorting.Name;
        const selectedGrouping = inputs.sidebarGrouping || SidebarGrouping.Off;

        return html`
            <span class="header-actions">
                <${VirSidebarSearch.assign({
                    query: inputs.searchQuery,
                    hasResult: inputs.hasSearchResult,
                })}></${VirSidebarSearch}>
                ${isAdminLoggedIn()
                    ? html`
                          <${ViraButton.assign({
                              icon: inputs.mobileModal ? mobilePlusIcon : LucidePlusIcon,
                              buttonSize,
                              color: ViraColorVariant.Positive,
                          })}
                              ${tooltip('Add folder', sidebarTooltipOptions)}
                              ${listen('click', () => {
                                  dispatch(
                                      new events.addFolderRequest({
                                          detail: undefined,
                                      }),
                                  );
                              })}
                          ></${ViraButton}>
                      `
                    : nothing}
                <${ViraMenuTrigger}>
                    <${ViraButton.assign({
                        icon: inputs.mobileModal ? mobileFilterIcon : LucideListFilterIcon,
                        buttonSize,
                        buttonEmphasis: ViraEmphasis.Subtle,
                        color: ViraColorVariant.Neutral,
                    })}
                        slot=${ViraMenuTrigger.slotNames['vira-menu-trigger-trigger']}
                        ${tooltip('Filter & sort sidebar', sidebarTooltipOptions)}
                    ></${ViraButton}>
                    ${renderMenuItemEntries(
                        getObjectTypedKeys(sidebarSortingLabels).map((sorting) => {
                            return {
                                content: sidebarSortingLabels[sorting],
                                iconOverride:
                                    selectedSorting === sorting ? LucideCheckIcon : undefined,
                                onClick() {
                                    if (selectedSorting !== sorting) {
                                        dispatch(
                                            new events.sortingSelect({
                                                detail: sorting,
                                            }),
                                        );
                                    }
                                },
                            };
                        }),
                    )}
                    <hr class="menu-divider" />
                    ${renderMenuItemEntries(
                        getObjectTypedKeys(sidebarGroupingLabels).map((grouping) => {
                            return {
                                content: sidebarGroupingLabels[grouping],
                                iconOverride:
                                    selectedGrouping === grouping ? LucideCheckIcon : undefined,
                                onClick() {
                                    if (selectedGrouping !== grouping) {
                                        dispatch(
                                            new events.groupingSelect({
                                                detail: grouping,
                                            }),
                                        );
                                    }
                                },
                            };
                        }),
                    )}
                    <hr class="menu-divider" />
                    ${renderMenuItemEntries([
                        {
                            content: 'Sort Folders',
                            iconOverride: inputs.sortFolders ? LucideCheckIcon : undefined,
                            onClick() {
                                dispatch(
                                    new events.sortFoldersChange({
                                        detail: !inputs.sortFolders,
                                    }),
                                );
                            },
                        },
                        {
                            content: 'Hide Inactive',
                            iconOverride: inputs.onlyShowRecent ? LucideCheckIcon : undefined,
                            onClick() {
                                dispatch(
                                    new events.hideInactiveChange({
                                        detail: !inputs.onlyShowRecent,
                                    }),
                                );
                            },
                        },
                        {
                            content: 'Show Hidden',
                            iconOverride: inputs.showHidden ? LucideCheckIcon : undefined,
                            onClick() {
                                dispatch(
                                    new events.showHiddenChange({
                                        detail: !inputs.showHidden,
                                    }),
                                );
                            },
                        },
                    ])}
                    <hr class="menu-divider" />
                    ${renderMenuItemEntries([
                        {
                            content: 'Archived threads…',
                            onClick() {
                                dispatch(
                                    new events.archivedThreadsRequest({
                                        detail: undefined,
                                    }),
                                );
                            },
                        },
                    ])}
                </${ViraMenuTrigger}>
                <${VirSidebarOptionsMenu.assign({
                    themeClient: inputs.themeClient,
                    mobileModal: inputs.mobileModal,
                })}></${VirSidebarOptionsMenu}>
            </span>
        `;
    },
});
