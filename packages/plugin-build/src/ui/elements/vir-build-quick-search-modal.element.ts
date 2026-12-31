import {buildPluginId} from '@agent-storm/common';
import {
    defineAppElement,
    defineShortcutAction,
    KeyboardPlatform,
    type AppContext,
} from '@agent-storm/core/frontend';
import {getOrSetFromMap} from '@augment-vir/common';
import {colorCss} from '@electrovir/color';
import {
    classMap,
    css,
    defineElementEvent,
    guard,
    html,
    listen,
    nothing,
    onDomCreated,
} from 'element-vir';
import {ViraInput, ViraModal, viraThemeByKeys} from 'vira';
import {type SidebarThread} from '../../build-api.js';
import {renderHighlighted, splitSearchTerms} from '../../util/search-highlight.js';
import {
    findPathName,
    findWorktreeBranch,
    type ThreadRepo,
    type ThreadRepoGroup,
} from '../../util/thread-timeline.js';

export const quickSearchShortcutAction = defineShortcutAction({
    pluginId: buildPluginId,
    name: 'quick-search',
    label: 'Search threads and folders',
    description:
        "Opens a search over the Build sidebar's folders and threads, including those in worktrees, to jump to one.",
    defaults: {
        [KeyboardPlatform.Mac]: [
            {
                code: 'KeyK',
                metaKey: true,
            },
        ],
        [KeyboardPlatform.Other]: [
            {
                code: 'KeyK',
                ctrlKey: true,
            },
        ],
    },
});

/** A folder when `thread` is undefined. */
type QuickSearchHit = Readonly<{
    repo: ThreadRepo;
    thread: Readonly<SidebarThread> | undefined;
}>;

const hitsByGroupList = new WeakMap<
    ReadonlyArray<ThreadRepoGroup>,
    ReadonlyArray<QuickSearchHit>
>();

/**
 * A search popup over the Build sidebar's folders and threads, opened by
 * {@link quickSearchShortcutAction}. Up and Down move the selection, and Enter or a click opens the
 * hit. Render it only while it should show: its query starts empty each time.
 */
export const VirBuildQuickSearchModal = defineAppElement<{
    context: AppContext;
    /** The sidebar's groups for `searchQuery`, matched and ordered as the sidebar's own search. */
    arrangeGroups: (searchQuery: string) => ReadonlyArray<ThreadRepoGroup>;
}>()({
    tagName: 'vir-build-quick-search-modal',
    events: {
        close: defineElementEvent<void>(),
        threadSelect: defineElementEvent<Readonly<SidebarThread>>(),
        /** The folder's path. */
        folderSelect: defineElementEvent<string>(),
    },
    state() {
        return {
            query: '',
            selectedIndex: 0,
        };
    },
    styles: css`
        .body {
            display: flex;
            flex-direction: column;
            gap: 8px;
            width: min(600px, calc(100dvw - 48px));
            height: min(480px, calc(100dvh - 160px));
            max-width: 100%;
            box-sizing: border-box;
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

        .row {
            display: flex;
            flex-direction: column;
            align-items: flex-start;
            gap: 2px;
            width: 100%;
            box-sizing: border-box;
            padding: 6px 8px;
            border: none;
            border-radius: 6px;
            background: transparent;
            font: inherit;
            text-align: left;
            cursor: pointer;
            color: inherit;

            &.thread {
                padding-left: 24px;
            }

            &.selected {
                background-color: ${viraThemeByKeys.grey['behind-fg']['small-body'].background
                    .value};
            }
        }

        .title {
            overflow-wrap: anywhere;
            color: ${viraThemeByKeys.grey.foreground['highest-contrast'].foreground.value};
        }

        .folder .title {
            font-weight: bold;
        }

        .details {
            overflow-wrap: anywhere;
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
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }
    `,
    render({inputs, state, updateState, dispatch, events, host}) {
        const searchTerms = splitSearchTerms(state.query);
        const folderInfo = inputs.context.folderData.value.folderInfo;
        const groups = inputs.arrangeGroups(state.query);
        const hits = getOrSetFromMap(hitsByGroupList, groups, () => {
            const orderedHits: QuickSearchHit[] = [];
            groups.forEach(({repo, threads}) => {
                orderedHits.push({
                    repo,
                    thread: undefined,
                });
                threads.forEach((thread) => {
                    orderedHits.push({
                        repo,
                        thread,
                    });
                });
            });
            return orderedHits;
        });
        const selectedIndex = Math.min(state.selectedIndex, hits.length - 1);

        function close() {
            dispatch(
                new events.close({
                    detail: undefined,
                }),
            );
        }

        function open(hit: QuickSearchHit | undefined) {
            if (hit?.thread) {
                dispatch(
                    new events.threadSelect({
                        detail: hit.thread,
                    }),
                );
            } else if (hit) {
                dispatch(
                    new events.folderSelect({
                        detail: hit.repo.path,
                    }),
                );
            }
        }

        function moveSelection(offset: number) {
            if (!hits.length) {
                return;
            }
            updateState({
                selectedIndex: (selectedIndex + offset + hits.length) % hits.length,
            });
            requestAnimationFrame(() => {
                host.shadowRoot.querySelector('.selected')?.scrollIntoView({
                    block: 'nearest',
                });
            });
        }

        function describeThread(thread: Readonly<SidebarThread>, repo: ThreadRepo) {
            if (thread.cwd === repo.path) {
                return repo.name;
            }
            const cwdFolderInfo = folderInfo.get(thread.cwd);
            const worktreeBranch = findWorktreeBranch({
                thread,
                folderInfo: cwdFolderInfo,
            });
            const worktreeFolderName = cwdFolderInfo?.name || findPathName(thread.cwd);
            const worktreeDetails =
                worktreeBranch && worktreeFolderName && worktreeBranch !== worktreeFolderName
                    ? `${worktreeFolderName} · ${worktreeBranch}`
                    : worktreeBranch || worktreeFolderName;
            return worktreeDetails ? `${repo.name} › ${worktreeDetails}` : repo.name;
        }

        return html`
            <${ViraModal.assign({
                open: true,
                modalTitle: 'Go to thread or folder',
            })}
                ${listen(ViraModal.events.modalClose, close)}
            >
                <div class="body">
                    <${ViraInput.assign({
                        value: state.query,
                        placeholder: 'Search folders, worktrees, and threads',
                        showClearButton: true,
                        disableBrowserHelps: true,
                    })}
                        ${onDomCreated((element) => {
                            /** The modal moves focus to its first focusable element once it opens. */
                            requestAnimationFrame(() => {
                                element.shadowRoot?.querySelector('input')?.focus();
                            });
                        })}
                        ${listen(ViraInput.events.valueChange, (event) => {
                            updateState({
                                query: event.detail,
                                selectedIndex: 0,
                            });
                        })}
                        ${listen('keydown', (event) => {
                            if (!(event instanceof KeyboardEvent) || event.isComposing) {
                                return;
                            } else if (event.key === 'ArrowDown') {
                                event.preventDefault();
                                moveSelection(1);
                            } else if (event.key === 'ArrowUp') {
                                event.preventDefault();
                                moveSelection(-1);
                            } else if (event.key === 'Enter') {
                                event.preventDefault();
                                open(hits[selectedIndex]);
                            }
                        })}
                    ></${ViraInput}>
                    <ul class="results">
                        ${hits.map((hit, index) => {
                            const title = hit.thread
                                ? hit.thread.title || 'New thread'
                                : hit.repo.name;
                            const details = hit.thread
                                ? describeThread(hit.thread, hit.repo)
                                : hit.repo.path;
                            return html`
                                <li>
                                    <button
                                        type="button"
                                        tabindex="-1"
                                        class=${classMap({
                                            row: true,
                                            folder: !hit.thread,
                                            thread: !!hit.thread,
                                            selected: index === selectedIndex,
                                        })}
                                        ${listen('pointermove', () => {
                                            if (state.selectedIndex !== index) {
                                                updateState({
                                                    selectedIndex: index,
                                                });
                                            }
                                        })}
                                        ${listen('click', () => {
                                            open(hit);
                                        })}
                                    >
                                        ${guard(
                                            [
                                                state.query,
                                                title,
                                                details,
                                            ],
                                            () => {
                                                return html`
                                                    <span class="title">
                                                        ${renderHighlighted({
                                                            text: title,
                                                            searchTerms,
                                                        })}
                                                    </span>
                                                    <span class="details">
                                                        ${renderHighlighted({
                                                            text: details,
                                                            searchTerms,
                                                        })}
                                                    </span>
                                                `;
                                            },
                                        )}
                                    </button>
                                </li>
                            `;
                        })}
                    </ul>
                    ${hits.length
                        ? nothing
                        : html`
                              <div class="message">Nothing matches.</div>
                          `}
                </div>
            </${ViraModal}>
        `;
    },
});
