// cspell:words unarchive unarchived unarchiving
import {type PluginCallResponse} from '@agent-storm/common';
import {defineAppElement, type AppContext} from '@agent-storm/core/frontend';
import {extractErrorMessage} from '@augment-vir/common';
import {colorCss} from '@electrovir/color';
import {getNowInUserTimezone, type AnyDuration} from 'date-vir';
import {
    asyncProp,
    classMap,
    css,
    defineElementEvent,
    guard,
    html,
    listen,
    nothing,
    onIntersect,
} from 'element-vir';
import {
    LucideArrowLeftIcon,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraInput,
    ViraModal,
    ViraRelativeTime,
    ViraSize,
    ViraTag,
    viraThemeByKeys,
} from 'vira';
import {type buildApi, type ChatThreadId, type SidebarThread} from '../../build-api.js';
import {createArchiveDateFormatter} from '../../util/archive-day-label.js';
import {buildClient} from '../../util/build-client.js';
import {renderHighlighted, splitSearchTerms} from '../../util/search-highlight.js';
import {findPathName} from '../../util/thread-timeline.js';
import {VirAiChatTimeline} from './vir-ai-chat-timeline.element.js';

type ArchivedThreadEntry = PluginCallResponse<
    typeof buildApi,
    'listArchivedThreads'
>['threads'][number];

const searchDelay = {
    milliseconds: 250,
} as const satisfies AnyDuration;

/**
 * The Build sidebar's archived threads, most recently archived first, with a search over their
 * titles and agent-attached keywords. A row opens a read-only preview of its thread with an
 * Unarchive button. Render it only while it should show: its search and list start fresh each
 * time.
 */
export const VirBuildArchivedThreadsModal = defineAppElement<{
    context: AppContext;
    /** Starts the list filtered to this folder, which the user can clear. */
    repoPath: string | undefined;
}>()({
    tagName: 'vir-build-archived-threads-modal',
    events: {
        close: defineElementEvent<void>(),
        /** The thread and its restored chats, already back in the sidebar's list on the server. */
        threadUnarchived:
            defineElementEvent<
                Readonly<PluginCallResponse<typeof buildApi, 'unarchiveSidebarThread'>>
            >(),
    },
    state() {
        return {
            searchQuery: '',
            folderFilter: undefined as string | undefined,
            entries:
                [] satisfies ReadonlyArray<ArchivedThreadEntry> as ReadonlyArray<ArchivedThreadEntry>,
            hasMore: false,
            pageRequest: undefined as object | undefined,
            isLoading: false,
            loadError: undefined as string | undefined,
            searchTimeout: undefined as ReturnType<typeof setTimeout> | undefined,
            previewEntry: undefined as ArchivedThreadEntry | undefined,
            previewRead: asyncProp({
                async updateCallback({threadId}: Readonly<{threadId: string}>) {
                    return await buildClient.call('readThread', {
                        /**
                         * `readThread` also takes a sidebar thread id, the fallback without a
                         * preview chat.
                         */
                        threadId: threadId satisfies string as ChatThreadId,
                    });
                },
            }),
            isUnarchiving: false,
            unarchiveError: undefined as string | undefined,
            /**
             * Loads the first page for the current search and folder, replacing the list, or the
             * page after the last loaded thread.
             */
            loadPage: (() => Promise.resolve()) as (isNextPage: boolean) => Promise<void>,
        };
    },
    init({inputs, updateState, host}) {
        async function loadPage(isNextPage: boolean) {
            /** Identifies this request, so an older one's response is dropped. */
            const pageRequest = {};
            const previousEntries = isNextPage ? host.instanceState.entries : [];
            updateState({
                pageRequest,
                isLoading: true,
                loadError: undefined,
                ...(isNextPage
                    ? {}
                    : {
                          entries: [],
                          hasMore: false,
                      }),
            });
            try {
                const page = await buildClient.call('listArchivedThreads', {
                    searchQuery: host.instanceState.searchQuery,
                    folder: host.instanceState.folderFilter,
                    afterThreadId: previousEntries.at(-1)?.thread.id,
                });
                if (host.instanceState.pageRequest === pageRequest) {
                    updateState({
                        entries: [
                            ...previousEntries,
                            ...page.threads,
                        ],
                        hasMore: page.hasMore,
                        isLoading: false,
                    });
                }
            } catch (error) {
                if (host.instanceState.pageRequest === pageRequest) {
                    updateState({
                        isLoading: false,
                        loadError: extractErrorMessage(error),
                    });
                }
            }
        }

        updateState({
            folderFilter: inputs.repoPath,
            loadPage,
        });
        void loadPage(false);
    },
    cleanup({state}) {
        clearTimeout(state.searchTimeout);
    },
    styles: css`
        .body {
            display: flex;
            flex-direction: column;
            gap: 12px;
            width: min(720px, calc(100dvw - 48px));
            height: min(640px, calc(100dvh - 160px));
            max-width: 100%;
            box-sizing: border-box;
        }

        .list-view,
        .preview-view {
            display: flex;
            flex-direction: column;
            flex-grow: 1;
            min-height: 0;
            gap: 12px;

            &.hidden {
                display: none;
            }
        }

        .controls {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            gap: 8px;

            & ${ViraInput} {
                flex-grow: 1;
                min-width: 0;
            }
        }

        .results {
            display: flex;
            flex-direction: column;
            flex-grow: 1;
            min-height: 0;
            overflow-y: auto;
            margin: 0;
            padding: 0;
            list-style: none;
        }

        .day-divider {
            position: sticky;
            top: 0;
            z-index: 1;
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 6px 0;
            background-color: ${viraThemeByKeys.grey.foreground.body.background.value};

            &::before {
                content: '';
                position: absolute;
                left: 0;
                right: 0;
                top: 50%;
                border-top: 1px solid
                    ${viraThemeByKeys.grey['behind-fg']['small-body'].background.value};
            }

            & span {
                position: relative;
                padding: 2px 12px;
                border: 1px solid
                    ${viraThemeByKeys.grey['behind-fg']['small-body'].background.value};
                border-radius: 999px;
                font-size: 12px;
                font-weight: bold;
                background-color: ${viraThemeByKeys.grey.foreground.body.background.value};
            }
        }

        .row {
            display: flex;
            flex-direction: column;
            align-items: flex-start;
            gap: 4px;
            width: 100%;
            box-sizing: border-box;
            padding: 8px;
            border: none;
            border-radius: 6px;
            background: transparent;
            font: inherit;
            text-align: left;
            cursor: pointer;
            color: inherit;

            &:hover,
            &:focus-visible {
                background-color: ${viraThemeByKeys.grey['behind-fg']['small-body'].background
                    .value};
            }
        }

        .title {
            overflow-wrap: anywhere;
            color: ${viraThemeByKeys.grey.foreground['highest-contrast'].foreground.value};
        }

        .details {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            gap: 6px;
            font-size: 12px;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        mark {
            border-radius: 2px;
            ${colorCss(viraThemeByKeys.yellow['behind-fg']['small-body'])}
        }

        .message {
            padding: 4px 8px;
            font-size: 12px;
            overflow-wrap: anywhere;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};

            &.error {
                color: ${viraThemeByKeys.red.foreground.body.foreground.value};
            }
        }

        .load-more {
            min-height: 1px;
        }

        .preview-header {
            display: flex;
            align-items: center;
            gap: 8px;

            & .title {
                flex-grow: 1;
                min-width: 0;
                font-weight: bold;
            }
        }

        .preview-timeline {
            flex-grow: 1;
            min-height: 0;
            overflow-y: auto;
        }

        @media (max-width: 420px) {
            .body {
                width: calc(100dvw - 32px);
            }
        }
    `,
    render({inputs, state, updateState, dispatch, events}) {
        const searchTerms = splitSearchTerms(state.searchQuery);
        const formatArchiveDate = state.entries.length
            ? createArchiveDateFormatter(getNowInUserTimezone())
            : undefined;
        const archiveDates = state.entries.map(({thread: {archivedAt}}) => {
            return archivedAt == undefined ? undefined : formatArchiveDate?.(archivedAt);
        });
        const folderInfo = inputs.context.folderData.value.folderInfo;
        const previewEntry = state.previewEntry;
        if (previewEntry) {
            state.previewRead.update({
                threadId: previewEntry.previewChatId || previewEntry.thread.id,
            });
        }

        function findFolderName(repoPath: string) {
            return folderInfo.get(repoPath)?.name || findPathName(repoPath);
        }

        function close() {
            dispatch(
                new events.close({
                    detail: undefined,
                }),
            );
        }

        function reloadSoon() {
            clearTimeout(state.searchTimeout);
            updateState({
                searchTimeout: setTimeout(() => {
                    void state.loadPage(false);
                }, searchDelay.milliseconds),
            });
        }

        async function unarchive(thread: Readonly<SidebarThread>) {
            /** A second click would recreate the same missing worktree again. */
            if (state.isUnarchiving) {
                return;
            }
            updateState({
                isUnarchiving: true,
                unarchiveError: undefined,
            });
            try {
                const unarchived = await buildClient.call('unarchiveSidebarThread', {
                    sidebarThreadId: thread.id,
                });
                dispatch(
                    new events.threadUnarchived({
                        detail: unarchived,
                    }),
                );
            } catch (error) {
                updateState({
                    isUnarchiving: false,
                    unarchiveError: extractErrorMessage(error),
                });
            }
        }

        const listMessage = state.loadError
            ? html`
                  <div class="message error">
                      Couldn't load archived threads. ${state.loadError}
                  </div>
              `
            : state.isLoading
              ? html`
                    <div class="message">Loading…</div>
                `
              : state.entries.length
                ? nothing
                : html`
                      <div class="message">
                          ${searchTerms.length
                              ? 'No archived threads match.'
                              : 'No archived threads.'}
                      </div>
                  `;

        return html`
            <${ViraModal.assign({
                open: true,
                modalTitle: 'Archived threads',
            })}
                ${listen(ViraModal.events.modalClose, close)}
            >
                <div class="body">
                    <div
                        class=${classMap({
                            'list-view': true,
                            hidden: !!previewEntry,
                        })}
                    >
                        <div class="controls">
                            <${ViraInput.assign({
                                value: state.searchQuery,
                                placeholder: 'Search titles and keywords',
                                showClearButton: true,
                                disableBrowserHelps: true,
                            })}
                                ${listen(ViraInput.events.valueChange, (event) => {
                                    updateState({
                                        searchQuery: event.detail,
                                    });
                                    reloadSoon();
                                })}
                            ></${ViraInput}>
                            ${state.folderFilter
                                ? html`
                                      <${ViraTag.assign({
                                          text: `In ${findFolderName(state.folderFilter)}`,
                                          isClickable: {
                                              cancellable: true,
                                          },
                                      })}
                                          ${listen(ViraTag.events.cancel, async () => {
                                              updateState({
                                                  folderFilter: undefined,
                                              });
                                              await state.loadPage(false);
                                          })}
                                      ></${ViraTag}>
                                  `
                                : nothing}
                        </div>
                        <ul class="results">
                            ${state.entries.map((entry, index) => {
                                const archiveDate = archiveDates[index];
                                const dayLabel = archiveDate?.dayLabel;
                                const title = entry.thread.title || 'New thread';
                                return html`
                                    ${dayLabel && dayLabel !== archiveDates[index - 1]?.dayLabel
                                        ? html`
                                              <li class="day-divider">
                                                  <span>${dayLabel}</span>
                                              </li>
                                          `
                                        : nothing}
                                    <li>
                                        <button
                                            type="button"
                                            class="row"
                                            ${listen('click', () => {
                                                updateState({
                                                    previewEntry: entry,
                                                    unarchiveError: undefined,
                                                });
                                            })}
                                        >
                                            <span class="title">
                                                ${guard(
                                                    [
                                                        state.searchQuery,
                                                        title,
                                                    ],
                                                    () => {
                                                        return renderHighlighted({
                                                            text: title,
                                                            searchTerms,
                                                        });
                                                    },
                                                )}
                                            </span>
                                            <span class="details">
                                                <span>
                                                    ${findFolderName(entry.thread.repoPath)}
                                                </span>
                                                ${archiveDate
                                                    ? html`
                                                          <span>
                                                              archived
                                                              <${ViraRelativeTime.assign({
                                                                  time: archiveDate.date,
                                                              })}></${ViraRelativeTime}>
                                                          </span>
                                                      `
                                                    : nothing}
                                                ${entry.matchedKeywords.map((keyword) => {
                                                    return html`
                                                        <${ViraTag.assign({
                                                            text: keyword,
                                                            size: ViraSize.Small,
                                                            color: ViraColorVariant.Brand,
                                                        })}></${ViraTag}>
                                                    `;
                                                })}
                                            </span>
                                        </button>
                                    </li>
                                `;
                            })}
                            ${state.hasMore && !state.isLoading && !state.loadError
                                ? html`
                                      <li
                                          class="load-more"
                                          ${onIntersect({}, async ({entry}) => {
                                              if (entry.isIntersecting) {
                                                  await state.loadPage(true);
                                              }
                                          })}
                                      ></li>
                                  `
                                : nothing}
                        </ul>
                        ${listMessage}
                        ${state.loadError
                            ? html`
                                  <${ViraButton.assign({
                                      text: 'Retry',
                                      buttonEmphasis: ViraEmphasis.Subtle,
                                      color: ViraColorVariant.Neutral,
                                  })}
                                      ${listen('click', async () => {
                                          await state.loadPage(!!state.entries.length);
                                      })}
                                  ></${ViraButton}>
                              `
                            : nothing}
                    </div>
                    ${previewEntry
                        ? html`
                              <div class="preview-view">
                                  <div class="preview-header">
                                      <${ViraButton.assign({
                                          icon: LucideArrowLeftIcon,
                                          buttonEmphasis: ViraEmphasis.Subtle,
                                          color: ViraColorVariant.Neutral,
                                          isDisabled: state.isUnarchiving,
                                      })}
                                          aria-label="Back to archived threads"
                                          ${listen('click', () => {
                                              if (!state.isUnarchiving) {
                                                  updateState({
                                                      previewEntry: undefined,
                                                  });
                                              }
                                          })}
                                      ></${ViraButton}>
                                      <span class="title">
                                          ${previewEntry.thread.title || 'New thread'}
                                      </span>
                                      <${ViraButton.assign({
                                          text: state.isUnarchiving ? 'Unarchiving…' : 'Unarchive',
                                          color: ViraColorVariant.Brand,
                                          isDisabled: state.isUnarchiving,
                                      })}
                                          ${listen('click', async () => {
                                              await unarchive(previewEntry.thread);
                                          })}
                                      ></${ViraButton}>
                                  </div>
                                  ${state.unarchiveError
                                      ? html`
                                            <div class="message error">${state.unarchiveError}</div>
                                        `
                                      : nothing}
                                  <div class="preview-timeline">
                                      ${state.previewRead.isResolved()
                                          ? html`
                                                <${VirAiChatTimeline.assign({
                                                    items: state.previewRead.value.items,
                                                    isRunning: false,
                                                    isTurnOpen: false,
                                                    backgroundTaskCount: 0,
                                                    commands: undefined,
                                                    hourCycle: inputs.context.hourCycle,
                                                })}></${VirAiChatTimeline}>
                                            `
                                          : state.previewRead.isError()
                                            ? html`
                                                  <div class="message error">
                                                      ${extractErrorMessage(
                                                          state.previewRead.value,
                                                      )}
                                                  </div>
                                              `
                                            : html`
                                                  <div class="message">Loading…</div>
                                              `}
                                  </div>
                              </div>
                          `
                        : nothing}
                </div>
            </${ViraModal}>
        `;
    },
});
