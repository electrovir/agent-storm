import {
    GitFileChange,
    splitFilePath,
    type PluginCallRequest,
    type PluginCallResponse,
} from '@agent-storm/common';
import {defineAppElement, VirSidebarSearch} from '@agent-storm/core/frontend';
import {
    changeBadgeColors,
    fileRowBadges,
    fileRowStyles,
} from '@agent-storm/plugin-diff/src/ui/elements/diff-file-row.js';
import {toFileIconUrl} from '@agent-storm/plugin-diff/src/util/file-icon.js';
import {check} from '@augment-vir/assert';
import {extractErrorMessage, wait} from '@augment-vir/common';
import {
    asyncProp,
    css,
    defineElementEvent,
    guard,
    html,
    listen,
    nothing,
    type AsyncProp,
} from 'element-vir';
import {
    createSizedIcon,
    LucideChevronDownIcon,
    LucideChevronRightIcon,
    LucideFolderIcon,
    LucideFolderOpenIcon,
    tooltip,
    ViraIcon,
    viraThemeByKeys,
} from 'vira';
import {type filesApi, type FileTree} from '../../files-api.js';
import {buildFileTreeRows, type FileTreeRow} from '../../util/file-tree-rows.js';
import {filesClient} from '../../util/files-client.js';

const expandedIcon = createSizedIcon(LucideChevronDownIcon, 14);
const collapsedIcon = createSizedIcon(LucideChevronRightIcon, 14);
const folderIcon = createSizedIcon(LucideFolderIcon, 16);
const openFolderIcon = createSizedIcon(LucideFolderOpenIcon, 16);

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
 * from the whole folder instead.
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

            &:hover {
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

        .message {
            padding: 8px 12px;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }
    `,
    render({inputs, state, updateState, dispatch, events}) {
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

        function renderTreeRow(row: FileTreeRow, isSelected: boolean) {
            const indent = css`
                padding-left: ${8 + row.depth * 12}px;
            `;
            if (row.isFolder) {
                return html`
                    <button
                        type="button"
                        class="row"
                        style=${indent}
                        ?data-ignored=${row.isIgnored}
                        ${listen('click', () => {
                            dispatch(
                                new events.folderToggle({
                                    detail: row.path,
                                }),
                            );
                        })}
                    >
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
                        <span class="file-basename">${row.name}</span>
                        ${row.hasChanges
                            ? html`
                                  <span class="change-dot" ${tooltip('Holds changed files')}></span>
                              `
                            : nothing}
                    </button>
                `;
            }
            /** Files sit one chevron's width further in, so their icons line up with folders'. */
            const fileIndent = css`
                padding-left: ${26 + row.depth * 12}px;
            `;
            return html`
                <button
                    type="button"
                    class="row"
                    style=${fileIndent}
                    ?data-selected=${isSelected}
                    ?data-ignored=${row.isIgnored}
                    ${listen('click', () => {
                        openFile(row.path);
                    })}
                >
                    <img class="file-icon" src=${toFileIconUrl(row.path)} alt="" />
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
                    ${row.change ? fileRowBadges[row.change] : nothing}
                </button>
            `;
        }

        function renderSearchRow(path: string, isSelected: boolean) {
            const pathParts = splitFilePath(path);
            return html`
                <button
                    type="button"
                    class="row"
                    data-sidebar-search-result
                    ?data-selected=${isSelected}
                    ${tooltip(path)}
                    ${listen('click', () => {
                        openFile(path);
                    })}
                >
                    <img class="file-icon" src=${toFileIconUrl(path)} alt="" />
                    <span class="file-basename">${pathParts.name}</span>
                    ${pathParts.folder
                        ? html`
                              <span class="result-folder">${pathParts.folder}</span>
                          `
                        : nothing}
                </button>
            `;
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
                    ${results.paths.map((path) => {
                        const isSelected = path === inputs.openPath;
                        return guard(
                            [
                                path,
                                isSelected,
                            ],
                            () => renderSearchRow(path, isSelected),
                        );
                    })}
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
                ? rows.map((row) => {
                      const isSelected = !row.isFolder && row.path === inputs.openPath;
                      return guard(
                          [
                              row,
                              isSelected,
                          ],
                          () => renderTreeRow(row, isSelected),
                      );
                  })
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
