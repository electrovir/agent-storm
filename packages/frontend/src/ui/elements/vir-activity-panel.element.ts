import {
    type ActivityRoute,
    type AnyActivityDefinition,
    type AppContext,
    type Setting,
    defineAppElement,
    ScreenSize,
    VirSidebarLayout,
} from '@agent-storm/core/frontend';
import {css, html, nothing} from 'element-vir';
import {VirMainTabs} from './vir-main-tabs.element.js';
import {renderUpdateBanner, VirUpdateBanner} from './vir-update-banner.element.js';

const shownSidebarLayouts = new WeakMap<
    Readonly<Setting<number>>,
    ReturnType<typeof VirSidebarLayout.assign>
>();
const hiddenSidebarLayouts = new WeakMap<
    Readonly<Setting<number>>,
    ReturnType<typeof VirSidebarLayout.assign>
>();

function assignSidebarLayout(widthSetting: Readonly<Setting<number>>, isSidebarHidden: boolean) {
    const layouts = isSidebarHidden ? hiddenSidebarLayouts : shownSidebarLayouts;
    const existing = layouts.get(widthSetting);
    if (existing) {
        return existing;
    }
    const assignment = VirSidebarLayout.assign({
        widthSetting,
        isSidebarHidden,
    });
    layouts.set(widthSetting, assignment);
    return assignment;
}

/** One activity's area: its sidebar beside its content, or its content alone. */
export const VirActivityPanel = defineAppElement<{
    context: AppContext;
    activity: AnyActivityDefinition;
    route: ActivityRoute;
    /** Whether the route selects this activity. */
    isShown: boolean;
}>()({
    tagName: 'vir-activity-panel',
    hostClasses: {
        'vir-activity-panel-hidden'({inputs}) {
            return !inputs.isShown;
        },
    },
    styles({hostClasses}) {
        return css`
            :host {
                display: flex;
                flex-direction: column;
                flex-grow: 1;
                min-width: 0;
                min-height: 0;
            }

            /*
             * Hidden rather than unmounted: every mounted pane group holds live /pty WebSocket(s)
             * and xterm scrollback, so unmounting on every activity switch would tear all of that
             * down.
             */
            ${hostClasses['vir-activity-panel-hidden'].selector} {
                display: none;
            }

            ${VirSidebarLayout} {
                flex-grow: 1;
            }

            .sidebar {
                display: flex;
                flex-direction: column;

                & > * {
                    flex-grow: 1;
                    min-height: 0;
                }

                & > ${VirUpdateBanner} {
                    flex-grow: 0;
                }
            }
        `;
    },
    render({inputs}) {
        const definition = inputs.activity;
        const context = inputs.context;
        const activityState = context.activityStates[definition.id];
        const route = inputs.route;
        /** An Activity tab has no room for the mobile menu, so it lays out as on desktop. */
        const isMobile = context.screenSize === ScreenSize.Mobile && !context.isInActivityTab;
        const isSidebarHidden = isMobile || !!context.activityTabSidebar?.isHidden;
        const content = definition.render({
            context,
            state: activityState,
            route,
            isShown: inputs.isShown,
        });

        return html`
            ${isMobile && definition.mobileMenuTitle == undefined
                ? html`
                      <${VirMainTabs.assign({
                          context,
                          activityId: definition.id,
                          isHorizontal: true,
                      })}></${VirMainTabs}>
                  `
                : nothing}
            ${definition.sidebar
                ? html`
                      <${assignSidebarLayout(definition.sidebar.widthSetting, isSidebarHidden)}>
                          ${isSidebarHidden
                              ? nothing
                              : html`
                                    <div
                                        class="sidebar"
                                        slot=${VirSidebarLayout.slotNames[
                                            'vir-sidebar-layout-sidebar'
                                        ]}
                                    >
                                        ${definition.sidebar.render({
                                            context,
                                            state: activityState,
                                            route,
                                        })}
                                        ${renderUpdateBanner({
                                            screenSize: context.screenSize,
                                            updateStatus:
                                                context.folderData.value.live?.updateStatus,
                                        })}
                                    </div>
                                `}
                          ${content}
                      </${VirSidebarLayout}>
                  `
                : content}
        `;
    },
});
