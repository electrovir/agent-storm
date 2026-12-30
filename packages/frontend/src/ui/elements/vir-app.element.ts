import {
    doNotificationRoutesMatch,
    isNotificationRouteShown,
    type AppNotification,
} from '@agent-storm/common';
import {
    applyThemeMode,
    applyTypography,
    createFolderData,
    createHourCycleObservable,
    createPaneRestarts,
    createPluginRegistry,
    createUiLayout,
    defineAppElement,
    installChunkErrorReload,
    installClientErrorLog,
    installClientPerfLog,
    isSettingsShortcut,
    observeScreenSize,
    resolvePluginSettings,
    resolveShortcuts,
    ScreenSize,
    SettingsSection,
    VirBook,
    type ActivityRoute,
    type AnyActivityDefinition,
    type AppContext,
    type NavigateOptions,
    type SettingsTarget,
} from '@agent-storm/core/frontend';
import {wait} from '@augment-vir/common';
import {colorCss} from '@electrovir/color';
import {css, html, listen, nothing, Observable, repeat} from 'element-vir';
import {themeDefaultKey} from 'theme-vir';
import {viraTheme, ViraThemeClient} from 'vira';
import {emptyActivitySubPaths, resolveActivityRoute} from '../../util/activity-route.js';
import {startInAppNotifications} from '../../util/in-app-notifications.js';
import {closePushNotifications, startPushNotifications} from '../../util/push-notifications.js';
import {bookRouteBase, router} from '../../util/router.js';
import {startUserInputReports} from '../../util/user-input-reports.js';
import {trackVisualViewportHeight} from '../../util/visual-viewport.js';
import {activityPane} from './activity-pane.js';
import {VirActivityPanel} from './vir-activity-panel.element.js';
import {VirAppModals} from './vir-app-modals.element.js';
import {VirMainTabs} from './vir-main-tabs.element.js';
import {VirMobileSidebar} from './vir-mobile-sidebar.element.js';
import {VirNotificationToasts} from './vir-notification-toasts.element.js';

installClientErrorLog();
installChunkErrorReload();
installClientPerfLog();
startUserInputReports();

const windowRoutesByActivity = new WeakMap<Readonly<AnyActivityDefinition>, ActivityRoute>();
const mountedActivitiesByHost = new WeakMap<
    HTMLElement,
    Readonly<{
        activities: AppContext['activities'];
        activityId: string;
        shown: Set<AnyActivityDefinition>;
        mounted: AppContext['activities'];
    }>
>();

function readMountedActivities({
    host,
    activities,
    activityId,
}: Readonly<{
    host: HTMLElement;
    activities: AppContext['activities'];
    activityId: string;
}>) {
    const cached = mountedActivitiesByHost.get(host);
    const hasSameCatalog = cached?.activities === activities;
    if (hasSameCatalog && cached.activityId === activityId) {
        return cached.mounted;
    }
    const shown = hasSameCatalog ? cached.shown : new Set<AnyActivityDefinition>();
    const previouslyShown = hasSameCatalog ? undefined : cached?.shown;
    const mounted = activities.filter((activity) => {
        const isActive = activity.id === activityId;
        if (isActive || previouslyShown?.has(activity)) {
            shown.add(activity);
        }
        return isActive || (activity.isKeptMounted && shown.has(activity));
    });
    mountedActivitiesByHost.set(host, {
        activities,
        activityId,
        shown,
        mounted,
    });
    return mounted;
}

function navigateWindow(paths: ReadonlyArray<string>, options?: Readonly<NavigateOptions>) {
    router.setRoute(
        {
            paths,
        },
        {
            replace: options?.replace,
        },
    );
}

function readWindowActivityRoute(
    activity: Readonly<AnyActivityDefinition>,
    subPaths: ReadonlyArray<string>,
) {
    const cached = windowRoutesByActivity.get(activity);
    if (cached?.subPaths === subPaths) {
        return cached;
    }
    const route = {
        subPaths,
        navigate(paths, options) {
            navigateWindow(
                [
                    activity.id,
                    ...paths,
                ],
                options,
            );
        },
    } satisfies ActivityRoute;
    windowRoutesByActivity.set(activity, route);
    return route;
}

function dismissNotifications(
    notifications: Observable<ReadonlyArray<AppNotification>>,
    ids: ReadonlyArray<string>,
) {
    const remaining = notifications.value.filter((notification) => {
        return !ids.includes(notification.id);
    });
    if (remaining.length !== notifications.value.length) {
        notifications.setValue(remaining);
    }
}

/**
 * The toasts that `route` shows. A persistent one would otherwise outlive what it announced, such
 * as a thread's "Finished." staying up through the thread's next turn.
 */
function findShownNotificationIds(
    notifications: ReadonlyArray<AppNotification>,
    route: ReadonlyArray<string>,
) {
    let ids: string[] | undefined;
    for (const {id, paths} of notifications) {
        if (
            isNotificationRouteShown({
                paths,
                route,
            })
        ) {
            ids ||= [];
            ids.push(id);
        }
    }
    return ids;
}

export const VirApp = defineAppElement()({
    tagName: 'vir-app',
    state() {
        const openedNotificationPaths = new Observable<ReadonlyArray<string> | undefined>({
            defaultValue: undefined,
        });
        const folderData = createFolderData();
        const paneRestarts = createPaneRestarts(folderData);
        const uiLayout = createUiLayout(folderData);
        /** The one theme client, so every theme switcher drives the same selection. */
        const themeClient = new ViraThemeClient({
            applyTheme: applyThemeMode,
        });
        return {
            route: router.readCurrentRoute(),
            openedNotificationPaths,
            openNotification(paths: ReadonlyArray<string>) {
                navigateWindow(paths);
                openedNotificationPaths.setValue(paths);
            },
            folderData,
            paneRestarts,
            uiLayout,
            /**
             * Corrected in `init`, once there's a host to measure. Avoids a flash of mobile on
             * desktop.
             */
            screenSize: ScreenSize.Desktop as ScreenSize,
            themeClient,
            hourCycle: createHourCycleObservable(),
            settingsTarget: new Observable<SettingsTarget>({
                defaultValue: {
                    section: SettingsSection.General,
                },
            }),
            isSettingsOpen: new Observable<boolean>({
                defaultValue: false,
            }),
            /** The toasts on screen, oldest first. */
            notifications: new Observable<ReadonlyArray<AppNotification>>({
                defaultValue: [],
            }),
            plugins: createPluginRegistry({
                hostPanes: [
                    activityPane,
                ],
                services: {
                    folderData,
                    paneRestarts,
                    uiLayout,
                    themeClient,
                },
                navigate(paths) {
                    router.setRoute({
                        paths,
                    });
                },
            }),
            inAppNotifications: undefined as ReturnType<typeof startInAppNotifications> | undefined,
            disposers: [] as ReadonlyArray<() => void>,
        };
    },
    styles: css`
        :host {
            display: flex;
            flex-direction: row;
            /*
             * Fixed to the visual viewport's offset so the app stays on screen when iOS pans the
             * visual viewport to reveal a focused input.
             */
            position: fixed;
            top: var(--app-viewport-offset-top, 0px);
            left: 0;
            width: 100%;
            /*
             * iOS Safari's 100dvh doesn't consistently shrink when the on-screen keyboard opens, so
             * the focused terminal ends up under the keyboard. trackVisualViewportHeight measures
             * the keyboard-free height instead; 100dvh covers the first paint and browsers without
             * the visual viewport API.
             */
            height: var(--app-viewport-height, 100dvh);
            /*
             * The theme tokens compile to CSS variables, so the whole app recolors live when the
             * theme client swaps them, instead of sitting on the browser's default white.
             */
            ${colorCss(viraTheme.colors[themeDefaultKey])};
            /*
             * If the layout ever overflows the visible viewport (e.g. during the keyboard's open
             * animation, before the new height is measured), clip it here instead of letting the
             * document scroll the tab bar off-screen. 'clip', not 'hidden', because iOS scrolls a
             * hidden box to reveal a focused input inside it.
             */
            overflow: clip;
        }
    `,
    init({state, updateState, host}) {
        /**
         * Capture phase, so the shortcut still opens Settings while a terminal or input has focus
         * and a handler there would otherwise consume the key first.
         */
        function openSettingsOnShortcut(event: KeyboardEvent) {
            if (!isSettingsShortcut(event)) {
                return;
            }
            event.preventDefault();
            state.isSettingsOpen.setValue(true);
        }
        globalThis.addEventListener('keydown', openSettingsOnShortcut, true);
        const inAppNotifications = startInAppNotifications({
            async onNotification(notification) {
                const visibleNotifications = [
                    notification,
                ];
                const currentNotifications = state.notifications.value;
                let index = currentNotifications.length;
                while (index > 0 && visibleNotifications.length < 5) {
                    index--;
                    const existing = currentNotifications[index];
                    if (
                        existing &&
                        !doNotificationRoutesMatch({
                            paths: existing.paths,
                            otherPaths: notification.paths,
                        })
                    ) {
                        visibleNotifications.push(existing);
                    }
                }
                visibleNotifications.reverse();
                state.notifications.setValue(visibleNotifications);
                if (notification.isPersistent) {
                    return;
                }
                await wait({
                    seconds: 10,
                });
                dismissNotifications(state.notifications, [
                    notification.id,
                ]);
            },
            async onDismissed(dismissedIds) {
                dismissNotifications(state.notifications, dismissedIds);
                await closePushNotifications({
                    ids: dismissedIds,
                });
            },
            async onRouteSeen(paths) {
                const seenIds = findShownNotificationIds(state.notifications.value, paths);
                if (seenIds) {
                    dismissNotifications(state.notifications, seenIds);
                    inAppNotifications.sendDismissed(seenIds);
                }
                await closePushNotifications({
                    route: paths,
                });
            },
        });
        updateState({
            inAppNotifications,
            disposers: [
                () => inAppNotifications.stop(),
                startPushNotifications(state.openNotification),
                state.folderData.listen(true, ({snapshot}, previous) => {
                    if (
                        !previous ||
                        snapshot?.settings.typography !== previous.snapshot?.settings.typography
                    ) {
                        applyTypography(snapshot?.settings);
                    }
                }),
                state.isSettingsOpen.listen(true, (isOpen) => {
                    /** Settings lists every plugin's sections, which only a loaded plugin has. */
                    if (isOpen) {
                        state.plugins.requestAll();
                    }
                }),
                router.listen(true, (route) => {
                    state.openedNotificationPaths.setValue(undefined);
                    updateState({
                        route,
                    });
                }),
                observeScreenSize(host, (screenSize) => {
                    updateState({
                        screenSize,
                    });
                }),
                trackVisualViewportHeight(host),
                () => {
                    globalThis.removeEventListener('keydown', openSettingsOnShortcut, true);
                },
            ],
        });
    },
    cleanup({state, host}) {
        mountedActivitiesByHost.delete(host);
        state.disposers.forEach((dispose) => dispose());
        state.folderData.destroy();
        state.uiLayout.destroy();
        state.plugins.destroy();
        state.hourCycle.destroy();
    },
    render({state, host}) {
        if (state.route.paths[0] === bookRouteBase) {
            mountedActivitiesByHost.delete(host);
            return html`
                <${VirBook.assign({
                    subPaths: state.route.paths.slice(1),
                })}
                    ${listen(VirBook.events.routeChange, (event) => {
                        router.setRoute({
                            paths: [
                                bookRouteBase,
                                ...event.detail,
                            ],
                        });
                    })}
                ></${VirBook}>
            `;
        }

        const openedNotificationPaths = state.openedNotificationPaths.value;
        const context: AppContext = {
            screenSize: state.screenSize,
            hourCycle: state.hourCycle.value,
            folderData: state.folderData,
            themeClient: state.themeClient,
            navigate: navigateWindow,
            ...state.plugins.value.contributions,
            activityStates: state.plugins.value.activityStates,
            plugins: state.plugins,
            isInActivityTab: false,
            consumeNotificationOpen(activityId) {
                if (
                    openedNotificationPaths?.[0] !== activityId ||
                    state.openedNotificationPaths.value !== openedNotificationPaths
                ) {
                    return false;
                }
                state.openedNotificationPaths.setValue(undefined);
                return true;
            },
            renderActivityTab({paths, navigate}) {
                const tabContext: AppContext = {
                    ...context,
                    navigate,
                    isInActivityTab: true,
                };
                const tabResolved = resolveActivityRoute({
                    paths,
                    context: tabContext,
                });
                const tabRedirect = tabResolved.redirect;
                if (tabRedirect) {
                    void Promise.resolve().then(() => {
                        navigate(tabRedirect.paths);
                    });
                }
                const tabActivity = tabResolved.activity;
                if (!tabActivity) {
                    return nothing;
                }
                return html`
                    <${VirActivityPanel.assign({
                        context: tabContext,
                        activity: tabActivity,
                        route: {
                            subPaths: tabResolved.subPaths,
                            navigate(subPaths) {
                                navigate([
                                    tabActivity.id,
                                    ...subPaths,
                                ]);
                            },
                        },
                        isShown: true,
                    })}></${VirActivityPanel}>
                `;
            },
            paneRestarts: state.paneRestarts,
            uiLayout: state.uiLayout,
            readPluginSettings(plugin) {
                const folderData = state.folderData.value;
                return resolvePluginSettings({
                    plugin,
                    settings: (folderData.live || folderData.snapshot)?.settings,
                });
            },
            readShortcuts(action) {
                const folderData = state.folderData.value;
                return resolveShortcuts({
                    action,
                    settings: (folderData.live || folderData.snapshot)?.settings,
                });
            },
            openSettings(target) {
                if (target) {
                    state.settingsTarget.setValue(target);
                }
                state.isSettingsOpen.setValue(true);
            },
        };

        const resolved = resolveActivityRoute({
            paths: state.route.paths,
            context,
        });
        const redirect = resolved.redirect;
        if (redirect) {
            void Promise.resolve().then(() => {
                router.setRoute(
                    {
                        paths: redirect.paths,
                    },
                    {
                        replace: redirect.replace,
                    },
                );
            });
        }
        const title = resolved.activity?.findTitle?.({
            context,
            state: resolved.state,
            subPaths: resolved.subPaths,
        });
        const documentTitle = title ? `Agent Storm • ${title}` : 'Agent Storm';
        if (document.title !== documentTitle) {
            document.title = documentTitle;
        }
        const isMobile = state.screenSize === ScreenSize.Mobile;
        const activityId = resolved.activity?.id || '';
        const mounted = readMountedActivities({
            host,
            activities: context.activities,
            activityId,
        });

        return html`
            ${isMobile
                ? nothing
                : html`
                      <${VirMainTabs.assign({
                          context,
                          activityId,
                      })}></${VirMainTabs}>
                  `}
            ${repeat(
                mounted,
                (activity) => activity,
                (activity) => {
                    const isShown = activity.id === activityId;
                    return html`
                        <${VirActivityPanel.assign({
                            context,
                            activity,
                            route: readWindowActivityRoute(
                                activity,
                                isShown ? resolved.subPaths : emptyActivitySubPaths,
                            ),
                            isShown,
                        })}></${VirActivityPanel}>
                    `;
                },
            )}
            ${isMobile && resolved.activity?.mobileMenuTitle != undefined
                ? html`
                      <${VirMobileSidebar.assign({
                          context,
                          activityId,
                          subPaths: resolved.subPaths,
                      })}></${VirMobileSidebar}>
                  `
                : nothing}
            <${VirAppModals.assign({
                context,
                settingsTarget: state.settingsTarget,
                isSettingsOpen: state.isSettingsOpen,
            })}></${VirAppModals}>
            <${VirNotificationToasts.assign({
                notifications: state.notifications.value,
                shouldHidePersistent: isMobile,
            })}
                ${listen(VirNotificationToasts.events.open, (event) => {
                    dismissNotifications(state.notifications, [
                        event.detail.id,
                    ]);
                    state.inAppNotifications?.sendDismissed([
                        event.detail.id,
                    ]);
                    state.openNotification(event.detail.paths);
                })}
                ${listen(VirNotificationToasts.events.dismiss, (event) => {
                    dismissNotifications(state.notifications, [
                        event.detail,
                    ]);
                    state.inAppNotifications?.sendDismissed([
                        event.detail,
                    ]);
                })}
            ></${VirNotificationToasts}>
        `;
    },
});
