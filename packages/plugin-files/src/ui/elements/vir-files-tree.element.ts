import {
    GitFileChange,
    splitFilePath,
    type PluginCallRequest,
    type PluginCallResponse,
} from '@agent-storm/common';
import {
    defineAppElement,
    sidebarContextMenuOffset,
    sidebarFolderMenuStyles,
    VirSidebarSearch,
} from '@agent-storm/core/frontend';
import {
    changeBadgeColors,
    fileRowBadges,
    fileRowStyles,
} from '@agent-storm/plugin-diff/src/ui/elements/diff-file-row.js';
import {toFileIconUrl} from '@agent-storm/plugin-diff/src/util/file-icon.js';
import {assertWrap, check} from '@augment-vir/assert';
import {extractErrorMessage, wait} from '@augment-vir/common';
import {
    asyncProp,
    css,
    defineElementEvent,
    guard,
    html,
    listen,
    nothing,
    onDomCreated,
    repeat,
    type AsyncProp,
    type HtmlInterpolation,
} from 'element-vir';
import {
    createSizedIcon,
    LucideChevronDownIcon,
    LucideChevronRightIcon,
    LucideFolderIcon,
    LucideFolderOpenIcon,
    PopoverAnchor,
    PopoverTrigger,
    renderMenuItemEntries,
    tooltip,
    ViraIcon,
    ViraMenuTrigger,
    viraThemeByKeys,
} from 'vira';
import {type filesApi, type FileTree} from '../../files-api.js';
import {buildFileTreeRows, joinFolderPath, type FileTreeRow} from '../../util/file-tree-rows.js';
import {filesClient} from '../../util/files-client.js';

const expandedIcon = createSizedIcon(LucideChevronDownIcon, 14);
const collapsedIcon = createSizedIcon(LucideChevronRightIcon, 14);
const folderIcon = createSizedIcon(LucideFolderIcon, 16);
const openFolderIcon = createSizedIcon(LucideFolderOpenIcon, 16);

const rowMenuTrigger = ViraMenuTrigger.assign({
    trigger: PopoverTrigger.ContextMenu,
    popoverAnchor: PopoverAnchor.Mouse,
    popoverOffset: sidebarContextMenuOffset,
});

const rowsByTree = new WeakMap<
    Readonly<FileTree>,
    Readonly<{
        expandedPaths: ReadonlyArray<string>;
        rows: ReadonlyArray<FileTreeRow>;
    }>
>();

function readTreeRows(params: Parameters<typeof buildFileTreeRows>[0]) {
    const cached = rowsByTree.get(params.tree);
    if (
        cached &&
        (cached.expandedPaths === params.expandedPaths ||
            check.deepEquals(cached.expandedPaths, params.expandedPaths))
    ) {
        return cached.rows;
    }
    const rows = buildFileTreeRows(params);
    rowsByTree.set(params.tree, {
        expandedPaths: params.expandedPaths,
        rows,
    });
    return rows;
}

/**
 * A folder's file tree, like VS Code's explorer: folders expand in place, git changes color the
 * file names, and ignored entries are dimmed. Typing in the header's search lists matching files
 * from the whole folder instead. Right-clicking an entry opens a menu for renaming it or copying
 * its path.
 */
export const VirFilesTree = defineAppElement<{
    folder: string;
    tree: Readonly<FileTree> | undefined;
    /** Why the tree couldn't be read. */
    treeProblem: string | undefined;
    expandedPaths: ReadonlyArray<string>;
    openPath: string;
}>()({
    tagName: 'vir-files-tree',
    events: {
        folderToggle: defineElementEvent<string>(),
        fileOpen: defineElementEvent<string>(),
        /** A double-clicked file, which opens in a tab of its own rather than the preview tab. */
        filePin: defineElementEvent<string>(),
        pathRename: defineElementEvent<{
            path: string;
            name: string;
        }>(),
    },
    state() {
        const search: AsyncProp<
            PluginCallResponse<typeof filesApi, 'searchFiles'> | undefined,
            Readonly<PluginCallRequest<typeof filesApi, 'searchFiles'>>
        > = asyncProp({
            async updateCallback(request) {
                if (!request.query) {
                    return undefined;
                }
                /** Waits out a burst of typing so only its final query reaches the server. */
                await wait({
                    milliseconds: 150,
                });
                if (search.lastParams !== request) {
                    return undefined;
                }
                return await filesClient.call('searchFiles', request);
            },
        });
        return {
            query: '',
            search,
            /** The entry whose menu is open. */
            menuPath: '',
            /** The entry whose name is being edited. */
            renamePath: '',
        };
    },
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            min-width: 0;
            min-height: 0;
            font-size: 13px;
        }

        ${fileRowStyles}
        ${sidebarFolderMenuStyles}

        /* A menu trigger is inline by default, which would shrink the row to its content. */
        ${ViraMenuTrigger} {
            display: flex;
        }

        .header {
            display: flex;
            flex-shrink: 0;
            align-items: center;
            box-sizing: border-box;
            /** The search input is absolutely positioned, so it gives the header no height. */
            min-height: 44px;
            padding: 8px 5px;
            border-bottom: 1px solid
                ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
        }

        .rows {
            display: flex;
            flex-direction: column;
            flex-grow: 1;
            min-height: 0;
            padding: 4px 0;
            overflow: auto;
        }

        .row {
            display: flex;
            flex-shrink: 0;
            align-items: center;
            gap: 4px;
            width: 100%;
            box-sizing: border-box;
            padding: 2px 8px;
            appearance: none;
            border: none;
            background: none;
            cursor: pointer;
            font: inherit;
            text-align: left;
            color: inherit;
            white-space: nowrap;

            &:hover,
            &[data-menu-open] {
                background-color: ${viraThemeByKeys.grey['behind-bg'].invisible.background.value};
            }

            &[data-selected] {
                background-color: ${viraThemeByKeys.blue['behind-bg'].decoration.background.value};
            }

            &[data-ignored] {
                opacity: 0.5;
            }
        }

        .chevron {
            display: flex;
            flex-shrink: 0;
            width: 14px;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .folder-icon {
            display: flex;
            flex-shrink: 0;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .change-dot {
            flex-shrink: 0;
            width: 6px;
            height: 6px;
            margin-right: 4px;
            border-radius: 50%;
            background-color: ${changeBadgeColors[GitFileChange.Modified]};
        }

        .result-folder {
            flex-shrink: 1;
            min-width: 0;
            overflow: hidden;
            text-overflow: ellipsis;
            font-size: 11px;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .rename-input {
            flex-grow: 1;
            min-width: 0;
            box-sizing: border-box;
            padding: 0 4px;
            border: 1px solid ${viraThemeByKeys.grey.foreground.decoration.foreground.value};
            border-radius: 4px;
            outline: none;
            font: inherit;
            /** The menu trigger turns off text selection, which Safari also applies to typing. */
            user-select: text;
            -webkit-user-select: text;
            background-color: ${viraThemeByKeys.grey['behind-bg'].body.foreground.value};
            color: ${viraThemeByKeys.grey.foreground.body.foreground.value};
        }

        .message {
            padding: 8px 12px;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }
    `,
    render({inputs, state, updateState, dispatch, events, host}) {
        const query = state.query.trim();
        state.search.update({
            folder: inputs.folder,
            query,
        });
        const results = state.search.isResolved() ? state.search.value : undefined;

        function openFile(path: string) {
            dispatch(
                new events.fileOpen({
                    detail: path,
                }),
            );
        }

        function commitRename(path: string, input: Readonly<HTMLInputElement>) {
            updateState({
                renamePath: '',
            });
            const name = input.value.trim();
            if (name && name !== splitFilePath(path).name) {
                dispatch(
                    new events.pathRename({
                        detail: {
                            path,
                            name,
                        },
                    }),
                );
            }
        }

        /** The entry's name, or an input for a new one while it is being renamed. */
        function renderName({
            path,
            isFolder,
            name,
        }: Readonly<{
            path: string;
            isFolder: boolean;
            name: HtmlInterpolation;
        }>) {
            if (state.renamePath !== path) {
                return name;
            }
            const oldName = splitFilePath(path).name;
            return html`
                <input
                    class="rename-input"
                    .value=${oldName}
                    aria-label="New name"
                    ${onDomCreated((element) => {
                        const input = assertWrap.instanceOf(element, HTMLInputElement);
                        input.focus();
                        /** Like VS Code, a file's extension starts out of the selection. */
                        const dotIndex = oldName.lastIndexOf('.');
                        input.setSelectionRange(
                            0,
                            dotIndex > 0 && !isFolder ? dotIndex : oldName.length,
                        );
                    })}
                    ${listen('keydown', (event) => {
                        event.stopPropagation();
                        if (event.key === 'Enter') {
                            commitRename(
                                path,
                                assertWrap.instanceOf(event.currentTarget, HTMLInputElement),
                            );
                        } else if (event.key === 'Escape') {
                            updateState({
                                renamePath: '',
                            });
                        }
                    })}
                    ${listen('blur', (event) => {
                        if (host.instanceState.renamePath === path) {
                            commitRename(
                                path,
                                assertWrap.instanceOf(event.currentTarget, HTMLInputElement),
                            );
                        }
                    })}
                    ${listen('click', (event) => {
                        event.stopPropagation();
                    })}
                    ${listen('dblclick', (event) => {
                        event.stopPropagation();
                    })}
                />
            `;
        }

        /**
         * A row inside its right-click menu. `onPress` runs on a click and on Enter or Space, and
         * F2 renames the entry like in VS Code.
         */
        function renderRow({
            path,
            isFolder,
            isSelected,
            isIgnored,
            isSearchResult,
            indent,
            onPress,
            content,
        }: Readonly<{
            path: string;
            isFolder: boolean;
            isSelected: boolean;
            isIgnored: boolean;
            isSearchResult: boolean;
            indent: ReturnType<typeof css> | undefined;
            onPress: () => void;
            content: HtmlInterpolation;
        }>) {
            const isMenuOpen = state.menuPath === path;
            return html`
                <${rowMenuTrigger}
                    ${listen(ViraMenuTrigger.events.openChange, (event) => {
                        updateState({
                            menuPath: event.detail ? path : '',
                        });
                    })}
                >
                    <div
                        slot=${ViraMenuTrigger.slotNames['vira-menu-trigger-trigger']}
                        class="row"
                        role="button"
                        tabindex="0"
                        style=${indent || nothing}
                        ?data-selected=${isSelected}
                        ?data-ignored=${isIgnored}
                        ?data-menu-open=${isMenuOpen}
                        ?data-sidebar-search-result=${isSearchResult}
                        ${isSearchResult ? tooltip(path) : nothing}
                        ${listen('click', onPress)}
                        ${listen('dblclick', () => {
                            if (!isFolder) {
                                dispatch(
                                    new events.filePin({
                                        detail: path,
                                    }),
                                );
                            }
                        })}
                        ${listen('keydown', (event) => {
                            if (event.target !== event.currentTarget) {
                                return;
                            } else if (event.key === 'F2') {
                                event.preventDefault();
                                updateState({
                                    renamePath: path,
                                });
                            } else if (
                                [
                                    'Enter',
                                    ' ',
                                ].includes(event.key)
                            ) {
                                event.preventDefault();
                                onPress();
                            }
                        })}
                    >
                        ${content}
                    </div>
                    ${isMenuOpen
                        ? renderMenuItemEntries([
                              {
                                  content: 'Rename',
                                  onClick() {
                                      updateState({
                                          renamePath: path,
                                      });
                                  },
                              },
                              {
                                  content: 'Copy path',
                                  async onClick() {
                                      await navigator.clipboard.writeText(
                                          joinFolderPath({
                                              parentPath: host.instanceInputs.folder,
                                              name: path,
                                          }),
                                      );
                                  },
                              },
                              {
                                  content: 'Copy relative path',
                                  async onClick() {
                                      await navigator.clipboard.writeText(path);
                                  },
                              },
                          ])
                        : nothing}
                </${ViraMenuTrigger}>
            `;
        }

        function renderTreeRow(row: FileTreeRow, isSelected: boolean) {
            if (row.isFolder) {
                return renderRow({
                    path: row.path,
                    isFolder: true,
                    isSelected: false,
                    isIgnored: row.isIgnored,
                    isSearchResult: false,
                    indent: css`
                        padding-left: ${8 + row.depth * 12}px;
                    `,
                    onPress() {
                        dispatch(
                            new events.folderToggle({
                                detail: row.path,
                            }),
                        );
                    },
                    content: html`
                        <${ViraIcon.assign({
                            icon: row.isExpanded ? expandedIcon : collapsedIcon,
                        })}
                            class="chevron"
                        ></${ViraIcon}>
                        <${ViraIcon.assign({
                            icon: row.isExpanded ? openFolderIcon : folderIcon,
                        })}
                            class="folder-icon"
                        ></${ViraIcon}>
                        ${renderName({
                            path: row.path,
                            isFolder: true,
                            name: html`
                                <span class="file-basename">${row.name}</span>
                            `,
                        })}
                        ${row.hasChanges
                            ? html`
                                  <span class="change-dot" ${tooltip('Holds changed files')}></span>
                              `
                            : nothing}
                    `,
                });
            }
            return renderRow({
                path: row.path,
                isFolder: false,
                isSelected,
                isIgnored: row.isIgnored,
                isSearchResult: false,
                /** Files sit one chevron's width further in, so their icons line up with folders'. */
                indent: css`
                    padding-left: ${26 + row.depth * 12}px;
                `,
                onPress() {
                    openFile(row.path);
                },
                content: html`
                    <img class="file-icon" src=${toFileIconUrl(row.path)} alt="" />
                    ${renderName({
                        path: row.path,
                        isFolder: false,
                        name: html`
                            <span
                                class="file-basename"
                                style=${row.change
                                    ? css`
                                          color: ${changeBadgeColors[row.change]};
                                      `
                                    : nothing}
                            >
                                ${row.name}
                            </span>
                        `,
                    })}
                    ${row.change ? fileRowBadges[row.change] : nothing}
                `,
            });
        }

        function renderSearchRow(path: string, isSelected: boolean) {
            const pathParts = splitFilePath(path);
            return renderRow({
                path,
                isFolder: false,
                isSelected,
                isIgnored: false,
                isSearchResult: true,
                indent: undefined,
                onPress() {
                    openFile(path);
                },
                content: html`
                    <img class="file-icon" src=${toFileIconUrl(path)} alt="" />
                    ${renderName({
                        path,
                        isFolder: false,
                        name: html`
                            <span class="file-basename">${pathParts.name}</span>
                        `,
                    })}
                    ${pathParts.folder
                        ? html`
                              <span class="result-folder">${pathParts.folder}</span>
                          `
                        : nothing}
                `,
            });
        }

        function renderSearchResults() {
            if (state.search.isError()) {
                return html`
                    <div class="message">${extractErrorMessage(state.search.value)}</div>
                `;
            } else if (!results) {
                return html`
                    <div class="message">Searching…</div>
                `;
            } else if (results.paths.length) {
                return html`
                    ${repeat(
                        results.paths,
                        (path) => path,
                        (path) => {
                            const isSelected = path === inputs.openPath;
                            return guard(
                                [
                                    path,
                                    isSelected,
                                    state.menuPath === path,
                                    state.renamePath === path,
                                ],
                                () => renderSearchRow(path, isSelected),
                            );
                        },
                    )}
                    ${results.isTruncated
                        ? html`
                              <div class="message">
                                  Showing the best matches. Type more to narrow.
                              </div>
                          `
                        : nothing}
                `;
            } else {
                return html`
                    <div class="message">No matching files.</div>
                `;
            }
        }

        function renderTree() {
            if (inputs.treeProblem) {
                return html`
                    <div class="message">${inputs.treeProblem}</div>
                `;
            } else if (!inputs.tree) {
                return html`
                    <div class="message">Loading…</div>
                `;
            } else if (inputs.tree.folders.find((listing) => !listing.path)?.isMissing) {
                return html`
                    <div class="message">This folder no longer exists.</div>
                `;
            }
            const rows = readTreeRows({
                tree: inputs.tree,
                expandedPaths: inputs.expandedPaths,
            });
            return rows.length
                ? repeat(
                      rows,
                      (row) => row.path,
                      (row) => {
                          const isSelected = !row.isFolder && row.path === inputs.openPath;
                          return guard(
                              [
                                  row,
                                  isSelected,
                                  state.menuPath === row.path,
                                  state.renamePath === row.path,
                              ],
                              () => renderTreeRow(row, isSelected),
                          );
                      },
                  )
                : html`
                      <div class="message">This folder is empty.</div>
                  `;
        }

        const firstResult = query ? results?.paths.at(0) : undefined;

        return html`
            <div
                class="header"
                ${listen(VirSidebarSearch.events.searchQueryChange, (event) => {
                    updateState({
                        query: event.detail,
                    });
                })}
                ${listen(VirSidebarSearch.events.searchSubmit, () => {
                    if (firstResult) {
                        openFile(firstResult);
                    }
                })}
            >
                <${VirSidebarSearch.assign({
                    query: state.query,
                    hasResult: !!firstResult,
                })}></${VirSidebarSearch}>
            </div>
            <div class="rows">${query ? renderSearchResults() : renderTree()}</div>
        `;
    },
});
