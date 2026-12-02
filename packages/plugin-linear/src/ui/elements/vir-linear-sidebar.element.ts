import {
    type ActivityRoute,
    type AppContext,
    createSettingsTarget,
    defineAppElement,
    ScreenSize,
} from '@agent-storm/core/frontend';
import {classMap, css, html, listen, nothing} from 'element-vir';
import {
    createSizedIcon,
    LucideRefreshCwIcon,
    LucideSettingsIcon,
    LucideStarIcon,
    tooltip,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraIcon,
    ViraSize,
    viraThemeByKeys,
} from 'vira';
import {toLinearCssColor} from '../../util/linear-color.js';
import {isLinearConnected, type LinearState, refreshLinear} from '../../util/linear-state.js';
import {linearSettingsSection} from './linear-settings-section.js';
import {VirLinearConnectPrompt} from './vir-linear-connect-prompt.element.js';

const starIcon = createSizedIcon(LucideStarIcon, 12);

/** The Linear tab's sidebar: the workspace's views, starred ones first, like Linear's own. */
export const VirLinearSidebar = defineAppElement<{
    context: AppContext;
    route: ActivityRoute;
    linearState: LinearState;
    activeViewId: string | undefined;
}>()({
    tagName: 'vir-linear-sidebar',
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            height: 100%;
            font-size: 13px;
            border-right: 1px solid ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
        }

        :host([data-mobile]) {
            font-size: 16px;
            border-right: none;
        }

        .header {
            display: flex;
            flex-shrink: 0;
            align-items: center;
            gap: 4px;
            padding: 8px 5px 8px 12px;
            border-bottom: 1px solid
                ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
        }

        .header-title {
            flex-grow: 1;
            font-weight: 600;
        }

        .list {
            display: flex;
            flex-direction: column;
            flex-grow: 1;
            min-height: 0;
            overflow-y: auto;
            padding: 4px 0 32px;
        }

        .view {
            display: flex;
            align-items: center;
            gap: 8px;
            padding: 5px 12px;
            border: none;
            background: none;
            color: inherit;
            font: inherit;
            text-align: start;
            cursor: pointer;

            &:hover {
                background-color: ${viraThemeByKeys.grey['behind-fg']['small-body'].background
                    .value};
            }

            &.active {
                background-color: ${viraThemeByKeys.blue['behind-fg']['small-body'].background
                    .value};
            }
        }

        .color {
            flex-shrink: 0;
            width: 8px;
            height: 8px;
            border-radius: 2px;
        }

        .name {
            flex-grow: 1;
            min-width: 0;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }

        .star {
            flex-shrink: 0;
            color: ${viraThemeByKeys.yellow.foreground.body.foreground.value};
        }

        .divider {
            margin: 4px 12px;
            border-top: 1px solid ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
        }

        .empty,
        .error {
            padding: 16px 12px;
            color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
        }

        .error {
            color: ${viraThemeByKeys.red.foreground.body.foreground.value};
            white-space: pre-wrap;
        }
    `,
    render({inputs, host}) {
        if (inputs.context.screenSize === ScreenSize.Mobile) {
            host.setAttribute('data-mobile', '');
        } else {
            host.removeAttribute('data-mobile');
        }
        const connection = inputs.linearState.connection.value;
        const views = connection?.isFavoritesOnly
            ? inputs.linearState.views.value?.filter((view) => view.isFavorite)
            : inputs.linearState.views.value;
        const firstUnpinnedIndex = views?.findIndex((view) => !view.isFavorite) ?? -1;

        function renderList() {
            if (!connection) {
                return html`
                    <span class="empty">Loading…</span>
                `;
            } else if (!isLinearConnected(connection)) {
                return html`
                    <${VirLinearConnectPrompt.assign({
                        context: inputs.context,
                        errorMessage: connection.errorMessage,
                    })}></${VirLinearConnectPrompt}>
                `;
            } else if (!views) {
                return inputs.linearState.loadError.value
                    ? nothing
                    : html`
                          <span class="empty">Loading…</span>
                      `;
            } else if (views.length) {
                return views.map((view, index) => {
                    return html`
                        ${index && index === firstUnpinnedIndex
                            ? html`
                                  <span class="divider"></span>
                              `
                            : nothing}
                        <button
                            class=${classMap({
                                view: true,
                                active: view.id === inputs.activeViewId,
                            })}
                            ${listen('click', () => {
                                inputs.route.navigate([
                                    view.id,
                                ]);
                            })}
                        >
                            <span
                                class="color"
                                style=${css`
                                    background-color: ${toLinearCssColor(view.color)};
                                `}
                            ></span>
                            <span class="name">${view.name}</span>
                            ${view.isFavorite
                                ? html`
                                      <${ViraIcon.assign({
                                          icon: starIcon,
                                      })}
                                          class="star"
                                      ></${ViraIcon}>
                                  `
                                : nothing}
                        </button>
                    `;
                });
            } else {
                return html`
                    <span class="empty">
                        ${connection.isFavoritesOnly
                            ? 'No starred views. Star a view in Linear to list it here.'
                            : 'No views.'}
                    </span>
                `;
            }
        }

        return html`
            <div class="header">
                <span class="header-title">Views</span>
                <${ViraButton.assign({
                    icon: LucideRefreshCwIcon,
                    buttonSize: ViraSize.Small,
                    buttonEmphasis: ViraEmphasis.Subtle,
                    color: ViraColorVariant.Neutral,
                })}
                    ${tooltip('Reload from Linear')}
                    ${listen('click', async () => {
                        await refreshLinear(inputs.linearState);
                    })}
                ></${ViraButton}>
                <${ViraButton.assign({
                    icon: LucideSettingsIcon,
                    buttonSize: ViraSize.Small,
                    buttonEmphasis: ViraEmphasis.Subtle,
                    color: ViraColorVariant.Neutral,
                })}
                    ${tooltip('Linear settings')}
                    ${listen('click', () => {
                        inputs.context.openSettings(
                            createSettingsTarget({
                                section: linearSettingsSection,
                                details: undefined,
                            }),
                        );
                    })}
                ></${ViraButton}>
            </div>
            <div class="list">
                ${inputs.linearState.loadError.value
                    ? html`
                          <span class="error">${inputs.linearState.loadError.value}</span>
                      `
                    : nothing}
                ${renderList()}
            </div>
        `;
    },
});
