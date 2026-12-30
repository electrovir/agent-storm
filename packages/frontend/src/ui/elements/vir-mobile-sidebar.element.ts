import {
    type AnyActivityDefinition,
    type AppContext,
    defineAppElement,
} from '@agent-storm/core/frontend';
import {assertWrap, check} from '@augment-vir/assert';
import {filterMap} from '@augment-vir/common';
import {queryThroughShadow} from '@augment-vir/web';
import {colorCss} from '@electrovir/color';
import {type AnyDuration} from 'date-vir';
import {css, html, listen, nothing, onDomCreated, repeat} from 'element-vir';
import {themeDefaultKey} from 'theme-vir';
import {
    createSizedIcon,
    LucideMenuIcon,
    LucideSettingsIcon,
    LucideXIcon,
    tooltip,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    viraShadows,
    ViraSize,
    ViraTabs,
    viraTheme,
} from 'vira';
import {findActivityById} from '../../util/activity-route.js';
import {listenToDrawerSwipes} from '../../util/drawer-swipes.js';
import {VirMainTabs} from './vir-main-tabs.element.js';
import {renderUpdateBanner, VirUpdateBanner} from './vir-update-banner.element.js';

const slideDuration = {
    milliseconds: 250,
} as const satisfies AnyDuration;
const closedTransform = 'translateX(-100%)';
const closeTimersByDrawer = new WeakMap<HTMLDialogElement, ReturnType<typeof setTimeout>>();
/** Paired with `ViraSize.Large` so the tap target lands near Apple's recommended 44px. */
const closeIcon = createSizedIcon(LucideXIcon, 24);
const settingsIcon = createSizedIcon(LucideSettingsIcon, 24);
const mountedSidebarsByVisitedIds = new WeakMap<
    ReadonlySet<string>,
    Readonly<{
        activities: AppContext['activities'];
        sidebars: ReadonlyArray<
            Readonly<{
                activity: AnyActivityDefinition;
                sidebar: NonNullable<AnyActivityDefinition['sidebar']>;
            }>
        >;
    }>
>();

function readMountedSidebars(
    activities: AppContext['activities'],
    shownActivityIds: ReadonlySet<string>,
) {
    const cached = mountedSidebarsByVisitedIds.get(shownActivityIds);
    if (cached?.activities === activities) {
        return cached.sidebars;
    }
    const sidebars = filterMap(
        activities,
        (activity) => {
            const sidebar = activity.sidebar;
            return sidebar && shownActivityIds.has(activity.id)
                ? {
                      activity,
                      sidebar,
                  }
                : undefined;
        },
        check.isDefined,
    );
    mountedSidebarsByVisitedIds.set(shownActivityIds, {
        activities,
        sidebars,
    });
    return sidebars;
}

function findPanel(dialog: Readonly<HTMLDialogElement>) {
    return assertWrap.instanceOf(dialog.firstElementChild, HTMLElement);
}

function cancelDrawerClose(dialog: Readonly<HTMLDialogElement>) {
    const timer = closeTimersByDrawer.get(dialog);
    if (timer != undefined) {
        clearTimeout(timer);
        closeTimersByDrawer.delete(dialog);
    }
}

/** Pins the drawer with `visibleWidth` pixels on screen, following a finger instead of animating. */
function holdDrawer({
    dialog,
    visibleWidth,
}: Readonly<{dialog: HTMLDialogElement; visibleWidth: number}>) {
    cancelDrawerClose(dialog);
    const panel = findPanel(dialog);
    panel.style.transition = 'none';
    panel.style.transform = `translateX(calc(${visibleWidth}px - 100%))`;
    if (!dialog.open) {
        dialog.showModal();
        const sidebar = panel.querySelector('.sidebar:not([data-hidden])');
        if (sidebar) {
            queryThroughShadow(sidebar, '[aria-current="page"]')?.scrollIntoView({
                block: 'center',
            });
        }
    }
}

/** Slides the drawer fully open or closed from wherever it sits now. */
function slideDrawer({dialog, isOpen}: Readonly<{dialog: HTMLDialogElement; isOpen: boolean}>) {
    if (!isOpen && (!dialog.open || closeTimersByDrawer.has(dialog))) {
        return;
    }
    const panel = findPanel(dialog);
    if (isOpen && !dialog.open) {
        holdDrawer({
            dialog,
            visibleWidth: 0,
        });
        /** Forces a layout so the drawer slides in from off screen instead of appearing in place. */
        panel.getBoundingClientRect();
    } else if (isOpen) {
        cancelDrawerClose(dialog);
    }
    panel.style.transition = '';
    panel.style.transform = isOpen ? '' : closedTransform;
    if (!isOpen) {
        closeTimersByDrawer.set(
            dialog,
            setTimeout(() => {
                closeTimersByDrawer.delete(dialog);
                dialog.close();
            }, slideDuration.milliseconds),
        );
    }
}

/**
 * Mobile's stand-in for the docked tab strip and sidebar: a hamburger button that opens them in a
 * full-screen drawer, beside a gear button that opens Settings. The drawer also follows a swipe in
 * from the screen's left edge, and a leftward swipe closes it. Opening it scrolls the sidebar to
 * its `aria-current="page"` row. Picking a folder or pull request, or opening Settings, closes the
 * drawer. While the route selects nothing in an activity with a sidebar, the drawer's contents fill
 * the screen in place of the stage, with no way to close them.
 */
export const VirMobileSidebar = defineAppElement<{
    context: AppContext;
    /** The activity the route selects. */
    activityId: string;
    /** The route's segments after `activityId`. */
    subPaths: ReadonlyArray<string>;
}>()({
    tagName: 'vir-mobile-sidebar',
    state() {
        return {
            dialogElement: undefined as HTMLDialogElement | undefined,
            removeSwipeListeners: undefined as (() => void) | undefined,
            /** Activities shown so far, so each sidebar only loads once it's needed. */
            shownActivityIds: new Set<string>(),
        };
    },
    cleanup({state}) {
        state.removeSwipeListeners?.();
    },
    styles: css`
        :host {
            display: inline-flex;
            gap: 16px;
            position: absolute;
            top: 6px;
            left: 6px;
            z-index: 2;
        }

        /* The same box as vir-app's, so the drawer covers exactly the keyboard-free app area. */
        dialog {
            position: fixed;
            top: var(--app-viewport-offset-top, 0px);
            right: auto;
            bottom: auto;
            left: 0;
            box-sizing: border-box;
            width: 100%;
            max-width: none;
            height: var(--app-viewport-height, 100dvh);
            max-height: none;
            margin: 0;
            padding: 0;
            border: none;
            display: flex;
            overflow: hidden;
            background: transparent;
            color: inherit;
            /* Safari focuses the dialog itself when it opens. */
            outline: none;

            /*
             * Hidden rather than the browser's default display: none, which collapses every
             * ViraCollapsibleWrapper to zero height until it re-measures after opening, too late to
             * scroll to the current row.
             */
            &:not([open], [data-inline]) {
                visibility: hidden;
            }

            /* Closing the drawer leaves its off-screen transform inline on the panel. */
            &[data-inline] > .panel {
                transform: none !important;
                transition: none;
            }

            &::backdrop {
                background: transparent;
            }
        }

        .panel {
            display: flex;
            flex-direction: column;
            flex-grow: 1;
            min-width: 0;
            min-height: 0;
            ${colorCss(viraTheme.colors[themeDefaultKey])}
            ${viraShadows.modal}
            transition: transform ${slideDuration.milliseconds}ms cubic-bezier(0.2, 0, 0, 1);
        }

        .header {
            display: flex;
            flex-shrink: 0;
            align-items: center;
            justify-content: space-between;
            gap: 16px;
            padding: 8px 8px 8px 16px;

            & h1 {
                margin: 0;
                font-size: 20px;
            }
        }

        ${VirMainTabs} {
            ${ViraTabs.cssVars['vira-tabs-font-size'].name}: 15px;
            ${ViraTabs.cssVars['vira-tabs-tab-padding-block'].name}: 12px;
        }

        .sidebar {
            display: flex;
            flex-direction: column;
            flex-grow: 1;
            min-height: 0;

            & > * {
                flex-grow: 1;
                min-width: 0;
                min-height: 0;
            }

            & > ${VirUpdateBanner} {
                flex-grow: 0;
            }
        }

        /* Hidden rather than unmounted, so switching tabs keeps each list's scroll position. */
        [data-hidden] {
            display: none;
        }
    `,
    render({inputs, state, updateState}) {
        const activityId = inputs.activityId;
        const shownActivityIds = state.shownActivityIds.has(activityId)
            ? state.shownActivityIds
            : new Set(state.shownActivityIds).add(activityId);
        if (shownActivityIds !== state.shownActivityIds) {
            updateState({
                shownActivityIds,
            });
        }
        const currentActivity = findActivityById(inputs.context.activities, activityId);
        const title = currentActivity?.mobileMenuTitle || '';
        /** The stage would only show a placeholder asking for a pick from this sidebar. */
        const isInline = !!currentActivity?.sidebar && !inputs.subPaths.length;

        function setOpen(isOpen: boolean) {
            if (state.dialogElement) {
                slideDrawer({
                    dialog: state.dialogElement,
                    isOpen,
                });
            }
        }

        /** Selecting anything in the drawer, or opening Settings from it, closes it. */
        const context: AppContext = {
            ...inputs.context,
            navigate(paths, options) {
                setOpen(false);
                inputs.context.navigate(paths, options);
            },
            openSettings(target) {
                setOpen(false);
                inputs.context.openSettings(target);
            },
        };

        return html`
            ${isInline
                ? nothing
                : html`
                      <${ViraButton.assign({
                          icon: LucideMenuIcon,
                          buttonSize: ViraSize.Small,
                          buttonEmphasis: ViraEmphasis.Subtle,
                          color: ViraColorVariant.Neutral,
                      })}
                          ${tooltip(`Open ${title.toLowerCase()}`)}
                          ${listen('click', () => {
                              setOpen(true);
                          })}
                      ></${ViraButton}>
                      <${ViraButton.assign({
                          icon: LucideSettingsIcon,
                          buttonSize: ViraSize.Small,
                          buttonEmphasis: ViraEmphasis.Subtle,
                          color: ViraColorVariant.Neutral,
                      })}
                          ${tooltip('Open settings')}
                          ${listen('click', () => {
                              inputs.context.openSettings(undefined);
                          })}
                      ></${ViraButton}>
                  `}
            <dialog
                ?data-inline=${isInline}
                ${onDomCreated((element) => {
                    const dialog = assertWrap.instanceOf(element, HTMLDialogElement);
                    updateState({
                        dialogElement: dialog,
                        removeSwipeListeners: listenToDrawerSwipes({
                            isOpen() {
                                return (
                                    dialog.open &&
                                    findPanel(dialog).style.transform !== closedTransform
                                );
                            },
                            onDragMove(visibleWidth) {
                                if (dialog.hasAttribute('data-inline')) {
                                    return;
                                }
                                holdDrawer({
                                    dialog,
                                    visibleWidth,
                                });
                            },
                            onDragEnd(isOpen) {
                                if (dialog.hasAttribute('data-inline')) {
                                    return;
                                }
                                slideDrawer({
                                    dialog,
                                    isOpen,
                                });
                            },
                        }),
                    });
                })}
                ${listen('cancel', (event) => {
                    /** Escape slides the drawer out instead of making it vanish. */
                    event.preventDefault();
                    setOpen(false);
                })}
            >
                <div class="panel">
                    <div class="header">
                        <h1>${title}</h1>
                        ${isInline
                            ? html`
                                  <${ViraButton.assign({
                                      icon: settingsIcon,
                                      buttonSize: ViraSize.Large,
                                      buttonEmphasis: ViraEmphasis.Subtle,
                                      color: ViraColorVariant.Neutral,
                                  })}
                                      aria-label="Open settings"
                                      ${listen('click', () => {
                                          inputs.context.openSettings(undefined);
                                      })}
                                  ></${ViraButton}>
                              `
                            : html`
                                  <${ViraButton.assign({
                                      icon: closeIcon,
                                      buttonSize: ViraSize.Large,
                                      buttonEmphasis: ViraEmphasis.Subtle,
                                      color: ViraColorVariant.Neutral,
                                  })}
                                      aria-label="Close"
                                      ${listen('click', () => {
                                          setOpen(false);
                                      })}
                                  ></${ViraButton}>
                              `}
                    </div>
                    <${VirMainTabs.assign({
                        context,
                        activityId,
                        isHorizontal: true,
                    })}></${VirMainTabs}>
                    ${repeat(
                        readMountedSidebars(context.activities, shownActivityIds),
                        ({activity}) => activity,
                        ({activity, sidebar}) => {
                            const isCurrent = activity.id === activityId;
                            return html`
                                <div class="sidebar" ?data-hidden=${!isCurrent}>
                                    ${sidebar.render({
                                        context,
                                        state: context.activityStates[activity.id],
                                        route: {
                                            subPaths: isCurrent ? inputs.subPaths : [],
                                            navigate(subPaths, options) {
                                                context.navigate(
                                                    [
                                                        activity.id,
                                                        ...subPaths,
                                                    ],
                                                    options,
                                                );
                                            },
                                        },
                                    })}
                                    ${renderUpdateBanner(
                                        context.screenSize,
                                        context.folderData.value.live?.updateStatus,
                                    )}
                                </div>
                            `;
                        },
                    )}
                </div>
            </dialog>
        `;
    },
});
