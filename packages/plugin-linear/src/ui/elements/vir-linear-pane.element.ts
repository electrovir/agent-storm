import {type AppContext, defineAppElement} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {extractErrorMessage} from '@augment-vir/common';
import {asyncProp, css, defineElementEvent, html, listen} from 'element-vir';
import {
    LucideArrowLeftIcon,
    LucideArrowRightIcon,
    tooltip,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraInput,
    ViraSize,
    viraThemeByKeys,
} from 'vira';
import {linearClient} from '../../util/linear-client.js';
import {type LinearTabState} from '../../util/linear-memory.js';
import {findLinearState, isLinearConnected} from '../../util/linear-state.js';
import {findTicketIds, parseTicketId} from '../../util/ticket-ids.js';
import {VirLinearConnectPrompt} from './vir-linear-connect-prompt.element.js';
import {VirLinearIssueList} from './vir-linear-issue-list.element.js';
import {VirLinearIssue} from './vir-linear-issue.element.js';

/** The first ticket id the folder's name or branch names, once Linear's team keys are known. */
export function findFolderTicketId({
    context,
    folder,
}: Readonly<{context: AppContext; folder: string}>) {
    const folderInfo = context.folderData.value.folderInfo.get(folder);
    const teamKeys = findLinearState(context)?.priority.value.teamKeys;
    return folderInfo && teamKeys
        ? findTicketIds({
              names: [
                  folderInfo.name,
                  folderInfo.branch,
              ].filter(check.isTruthy),
              teamKeys,
          })[0]
        : undefined;
}

/** A Linear tab: the folder's ticket, a search box, and the tickets opened from either. */
export const VirLinearPane = defineAppElement<{
    context: AppContext;
    folder: string;
    tabState: Readonly<LinearTabState>;
}>()({
    tagName: 'vir-linear-pane',
    events: {
        tabStateChange: defineElementEvent<LinearTabState>(),
    },
    state() {
        return {
            searchInput: '',
            /** The term whose results show in place of the ticket. Empty while showing a ticket. */
            searchedTerm: '',
            results: asyncProp({
                async updateCallback(term: string) {
                    return term
                        ? (
                              await linearClient.call('searchIssues', {
                                  term,
                              })
                          ).issues
                        : [];
                },
            }),
        };
    },
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            height: 100%;
            min-height: 0;
        }

        .bar {
            display: flex;
            flex-shrink: 0;
            align-items: center;
            gap: 4px;
            padding: 6px 8px;
            border-bottom: 1px solid
                ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};

            & ${ViraInput} {
                flex-grow: 1;
            }
        }

        .content {
            display: flex;
            flex-direction: column;
            flex-grow: 1;
            min-height: 0;
            overflow-y: auto;
        }

        .empty,
        .error {
            padding: 32px 16px;
            text-align: center;
            color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
        }

        .error {
            color: ${viraThemeByKeys.red.foreground.body.foreground.value};
            white-space: pre-wrap;
        }
    `,
    render({inputs, state, updateState, dispatch, events}) {
        const linearState = findLinearState(inputs.context);
        const connection = linearState?.connection.value;
        if (!linearState) {
            return html`
                <span class="empty">Turn on the Linear tab to use Linear tabs.</span>
            `;
        } else if (!connection) {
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
        }

        const history = inputs.tabState.history;
        const historyIndex = Math.min(inputs.tabState.historyIndex, history.length - 1);
        const identifier =
            history[historyIndex] ||
            findFolderTicketId({
                context: inputs.context,
                folder: inputs.folder,
            });

        function openIssue(nextIdentifier: string) {
            updateState({
                searchInput: '',
                searchedTerm: '',
            });
            const kept = history.slice(0, historyIndex + 1);
            dispatch(
                new events.tabStateChange({
                    detail: {
                        history: [
                            ...(kept.length
                                ? kept
                                : [
                                      '',
                                  ]),
                            nextIdentifier,
                        ],
                        historyIndex: Math.max(kept.length, 1),
                    },
                }),
            );
        }

        function moveInHistory(offset: number) {
            updateState({
                searchedTerm: '',
            });
            dispatch(
                new events.tabStateChange({
                    detail: {
                        history,
                        historyIndex: historyIndex + offset,
                    },
                }),
            );
        }

        function search() {
            const term = state.searchInput.trim();
            const ticketId = parseTicketId(term);
            if (ticketId) {
                openIssue(`${ticketId.teamKey}-${ticketId.number}`);
                return;
            }
            updateState({
                searchedTerm: term,
            });
        }

        state.results.update(state.searchedTerm);

        function renderContent() {
            if (state.searchedTerm) {
                if (state.results.isError()) {
                    return html`
                        <span class="error">${extractErrorMessage(state.results.value)}</span>
                    `;
                } else if (state.results.isResolved()) {
                    return state.results.value.length
                        ? html`
                              <${VirLinearIssueList.assign({
                                  issues: state.results.value,
                              })}
                                  ${listen(VirLinearIssueList.events.issueSelected, (event) => {
                                      openIssue(event.detail);
                                  })}
                              ></${VirLinearIssueList}>
                          `
                        : html`
                              <span class="empty">No tickets match "${state.searchedTerm}".</span>
                          `;
                } else {
                    return html`
                        <span class="empty">Searching…</span>
                    `;
                }
            } else if (identifier) {
                return html`
                    <${VirLinearIssue.assign({
                        context: inputs.context,
                        identifier,
                    })}
                        ${listen(VirLinearIssue.events.issueSelected, (event) => {
                            openIssue(event.detail);
                        })}
                    ></${VirLinearIssue}>
                `;
            } else {
                return html`
                    <span class="empty">
                        This folder's name and branch don't name a Linear ticket. Search for one
                        above.
                    </span>
                `;
            }
        }

        return html`
            <div class="bar">
                <${ViraButton.assign({
                    icon: LucideArrowLeftIcon,
                    buttonSize: ViraSize.Small,
                    buttonEmphasis: ViraEmphasis.Subtle,
                    color: ViraColorVariant.Neutral,
                    isDisabled: historyIndex <= 0 && !state.searchedTerm,
                })}
                    ${tooltip('Back')}
                    ${listen('click', () => {
                        if (state.searchedTerm) {
                            updateState({
                                searchedTerm: '',
                            });
                        } else if (historyIndex > 0) {
                            moveInHistory(-1);
                        }
                    })}
                ></${ViraButton}>
                <${ViraButton.assign({
                    icon: LucideArrowRightIcon,
                    buttonSize: ViraSize.Small,
                    buttonEmphasis: ViraEmphasis.Subtle,
                    color: ViraColorVariant.Neutral,
                    isDisabled: historyIndex >= history.length - 1,
                })}
                    ${tooltip('Forward')}
                    ${listen('click', () => {
                        if (historyIndex < history.length - 1) {
                            moveInHistory(1);
                        }
                    })}
                ></${ViraButton}>
                <${ViraInput.assign({
                    value: state.searchInput,
                    placeholder: 'Search Linear, or enter a ticket id',
                    showClearButton: true,
                    disableBrowserHelps: true,
                })}
                    ${listen(ViraInput.events.valueChange, (event) => {
                        updateState({
                            searchInput: event.detail,
                            ...(event.detail
                                ? {}
                                : {
                                      searchedTerm: '',
                                  }),
                        });
                    })}
                    ${listen('keydown', (event) => {
                        if (event.key === 'Enter') {
                            search();
                        }
                    })}
                ></${ViraInput}>
            </div>
            <div class="content">${renderContent()}</div>
        `;
    },
});
