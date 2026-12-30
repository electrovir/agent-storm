import {
    defineAppElement,
    groupPaneAttentionScopes,
    isAdminLoggedIn,
    paneAttentionDisplays,
    SettingsSection,
    VirSidebarOptionsMenu,
    VirSidebarSearch,
    type ActivityRoute,
    type AppContext,
} from '@agent-storm/core/frontend';
import {css, html, listen, nothing} from 'element-vir';
import {ViraIcon, viraThemeByKeys} from 'vira';
import {BotState, isBotsScope, toBotsConfigScope, toBotScope} from '../../bots-api.js';
import {type BotsSnapshot} from '../../util/bots-state.js';
import {findSelectedBotsTarget} from '../../util/bots-targets.js';
import {botStateTags, listErrorTag, renderTag} from './bots-display.js';
import {VirBotsInstall} from './vir-bots-install.element.js';
import {VirBotsTimeUntil} from './vir-bots-time-until.element.js';
import {VirBotsUpdateStatus} from './vir-bots-update-status.element.js';

/**
 * The Bots tab's sidebar: each repo with installed bots and bots in its
 * `.agent-storm/agent-storm.config` file.
 */
export const VirBotsSidebar = defineAppElement<{
    context: AppContext;
    snapshot: BotsSnapshot;
    route: ActivityRoute;
    /** Sizes the sidebar for fingers, inside the mobile drawer. */
    mobileModal: boolean;
}>()({
    tagName: 'vir-bots-sidebar',
    state() {
        return {
            searchQuery: '',
        };
    },
    hostClasses: {
        'vir-bots-sidebar-mobile'({inputs}) {
            return inputs.mobileModal;
        },
    },
    styles({hostClasses}) {
        return css`
            :host {
                display: flex;
                flex-direction: column;
                height: 100%;
                font-size: 13px;
            }

            .header {
                display: flex;
                align-items: center;
                justify-content: space-between;
                flex-wrap: wrap;
                gap: 6px;
                padding: 8px 5px;
                border-bottom: 1px solid
                    ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
            }

            .list {
                display: flex;
                flex-direction: column;
                gap: 4px;
                flex-grow: 1;
                min-height: 0;
                overflow-y: auto;
                padding: 8px 0;
            }

            .note {
                padding: 0 12px;
                color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
            }

            .error {
                padding: 0 12px;
                color: ${viraThemeByKeys.red.foreground.body.foreground.value};
                overflow-wrap: anywhere;
            }

            .repo {
                display: flex;
                flex-direction: column;
                gap: 2px;
            }

            .repo-name {
                padding: 6px 8px 2px;
                font-weight: bold;
            }

            ${VirBotsUpdateStatus} {
                padding: 4px 8px 4px var(--bot-indent, 20px);
            }

            .row {
                position: relative;
                display: flex;
                align-items: center;
                gap: 6px;
                padding: 1px 5px 1px var(--bot-indent, 20px);
                min-height: 22px;
                box-sizing: border-box;
                font-weight: 400;
                cursor: pointer;
                user-select: none;

                &:hover {
                    background-color: ${viraThemeByKeys.grey['behind-fg']['small-body'].background
                        .value};
                }

                &[data-active] {
                    background-color: ${viraThemeByKeys.blue['behind-fg']['small-body'].background
                        .value};
                }
            }

            .attention {
                position: absolute;
                left: 0;
                display: flex;
                justify-content: center;
                width: var(--bot-indent, 20px);
            }

            .row-name {
                flex-grow: 1;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
            }

            .next-run {
                color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
                font-size: 12px;
            }

            ${hostClasses['vir-bots-sidebar-mobile'].selector} {
                font-size: 16px;
                --bot-indent: 32px;

                & .header {
                    gap: 10px;
                    padding: 12px 16px;
                }

                & .note,
                & .error {
                    padding: 0 16px;
                }

                & .repo-name {
                    padding: 10px 16px 4px;
                }

                & .row {
                    min-height: 48px;
                    box-sizing: border-box;
                    gap: 10px;
                    padding: 6px 16px 6px var(--bot-indent);
                }

                & .next-run {
                    font-size: 13px;
                }
            }
        `;
    },
    render({inputs, state, updateState}) {
        const repos = inputs.snapshot.state?.repos || [];
        const isAdmin = isAdminLoggedIn();
        const target = findSelectedBotsTarget({
            repos,
            selectedId: inputs.route.subPaths[0],
        });
        const activeId = target?.bot?.botId || target?.repo.repoId;
        const query = state.searchQuery.trim().toLowerCase();

        const paneAttentionScopes = groupPaneAttentionScopes(inputs.context, isBotsScope);

        function renderAttention(scope: string) {
            const attention = paneAttentionScopes?.find(({scopes}) => scopes.has(scope))?.attention;
            return attention
                ? html`
                      <span
                          class="attention"
                          role="img"
                          aria-label=${paneAttentionDisplays[attention].label}
                      >
                          <${ViraIcon.assign({
                              icon: paneAttentionDisplays[attention].icon,
                          })}></${ViraIcon}>
                      </span>
                  `
                : nothing;
        }

        function isMatch(text: string) {
            return text.toLowerCase().includes(query);
        }

        const configRowName = 'agent-storm.config';
        const shownRepos = repos
            .map((repo) => {
                const isRepoMatch = !query || isMatch(repo.name);
                return {
                    repo: {
                        ...repo,
                        pendingBots: isAdmin
                            ? repo.pendingBots.filter(({name}) => {
                                  return (
                                      !repo.dismissed.includes(name) &&
                                      (isRepoMatch || isMatch(name))
                                  );
                              })
                            : [],
                        needsInstall:
                            isAdmin &&
                            isRepoMatch &&
                            repo.needsInstall &&
                            !repo.dismissed.includes(''),
                    },
                    hasConfigRow: !!repo.listError && (isRepoMatch || isMatch(configRowName)),
                    bots: isRepoMatch ? repo.bots : repo.bots.filter((bot) => isMatch(bot.name)),
                };
            })
            .filter(({repo, hasConfigRow, bots}) => {
                return (
                    hasConfigRow ||
                    bots.length ||
                    repo.pendingBots.length ||
                    repo.needsInstall ||
                    repo.updateStep
                );
            });
        const firstResult = shownRepos.find(({hasConfigRow, bots}) => hasConfigRow || bots.length);
        const firstResultId = firstResult?.hasConfigRow
            ? firstResult.repo.repoId
            : firstResult?.bots[0]?.botId;

        function renderList() {
            if (!inputs.snapshot.state) {
                return inputs.snapshot.loadError
                    ? html`
                          <div class="error">${inputs.snapshot.loadError}</div>
                      `
                    : html`
                          <div class="note">Loading…</div>
                      `;
            } else if (!repos.length) {
                return html`
                    <div class="note">No bots found in trusted repos.</div>
                `;
            } else if (!shownRepos.length && !query) {
                return html`
                    <div class="note">No bots installed.</div>
                `;
            } else if (shownRepos.length) {
                return shownRepos.map(({repo, hasConfigRow, bots}) => {
                    return html`
                        <div class="repo">
                            <div class="repo-name">${repo.name}</div>
                            ${isAdmin && repo.updateStep
                                ? html`
                                      <${VirBotsUpdateStatus.assign({
                                          repoPath: repo.repoPath,
                                          updateStep: repo.updateStep,
                                      })}></${VirBotsUpdateStatus}>
                                  `
                                : nothing}
                            ${hasConfigRow
                                ? html`
                                      <div
                                          class="row"
                                          data-sidebar-search-result
                                          ?data-active=${activeId === repo.repoId}
                                          ${listen('click', () => {
                                              inputs.route.navigate([
                                                  repo.repoId,
                                              ]);
                                          })}
                                      >
                                          ${renderAttention(toBotsConfigScope(repo.repoId))}
                                          <span class="row-name">${configRowName}</span>
                                          ${renderTag(listErrorTag)}
                                      </div>
                                  `
                                : nothing}
                            ${bots.map((bot) => {
                                return html`
                                    <div
                                        class="row"
                                        data-sidebar-search-result
                                        ?data-active=${activeId === bot.botId}
                                        ${listen('click', () => {
                                            inputs.route.navigate([
                                                bot.botId,
                                            ]);
                                        })}
                                    >
                                        ${renderAttention(toBotScope(bot.botId))}
                                        <span class="row-name">${bot.name}</span>
                                        ${bot.nextRunAt
                                            ? html`
                                                  <span class="next-run">
                                                      <${VirBotsTimeUntil.assign({
                                                          time: bot.nextRunAt,
                                                      })}></${VirBotsTimeUntil}>
                                                  </span>
                                              `
                                            : nothing}
                                        ${renderTag(
                                            bot.loadError
                                                ? botStateTags[BotState.Failed]
                                                : botStateTags[bot.state],
                                        )}
                                    </div>
                                `;
                            })}
                            <${VirBotsInstall.assign({
                                repo,
                            })}></${VirBotsInstall}>
                        </div>
                    `;
                });
            } else {
                return html`
                    <div class="note">No matching bots.</div>
                `;
            }
        }

        return html`
            <div
                class="header"
                ${listen(VirSidebarSearch.events.searchQueryChange, (event) => {
                    updateState({
                        searchQuery: event.detail,
                    });
                })}
                ${listen(VirSidebarSearch.events.searchSubmit, () => {
                    if (firstResultId) {
                        inputs.route.navigate([
                            firstResultId,
                        ]);
                    }
                })}
            >
                <${VirSidebarSearch.assign({
                    query: state.searchQuery,
                    hasResult: !!firstResultId,
                })}></${VirSidebarSearch}>
                <${VirSidebarOptionsMenu.assign({
                    themeClient: inputs.context.themeClient,
                    mobileModal: inputs.mobileModal,
                })}
                    ${listen(VirSidebarOptionsMenu.events.settingsRequest, () => {
                        inputs.context.openSettings({
                            section: SettingsSection.General,
                        });
                    })}
                ></${VirSidebarOptionsMenu}>
            </div>
            <div class="list">${renderList()}</div>
        `;
    },
});
