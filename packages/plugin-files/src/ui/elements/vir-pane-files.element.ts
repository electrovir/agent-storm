import {splitFilePath, toAncestorPaths, type FilesTabState} from '@agent-storm/common';
import {
    defineAppElement,
    isDarkMode,
    listenToDarkMode,
    VirSidebarLayout,
} from '@agent-storm/core/frontend';
import {toFileIconUrl} from '@agent-storm/plugin-diff/src/util/file-icon.js';
import {extractErrorMessage, getOrSetFromMap, removeDuplicates} from '@augment-vir/common';
import {convertDuration} from 'date-vir';
import {css, defineElementEvent, html, listen, nothing, repeat} from 'element-vir';
import {
    createSizedIcon,
    LucidePanelLeftIcon,
    LucideXIcon,
    tooltip,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraIcon,
    ViraSize,
    viraThemeByKeys,
} from 'vira';
import {type FileTree} from '../../files-api.js';
import {
    closeFileTab,
    isAtOrInside,
    movePath,
    openFileTab,
    resolveFileTabs,
} from '../../util/file-tabs.js';
import {toVisibleFolderPaths} from '../../util/file-tree-rows.js';
import {filesClient} from '../../util/files-client.js';
import {filesTreeWidth} from '../../util/files-memory.js';
import {confirmDiscard, unsavedPathsByTabId} from '../../util/unsaved-tabs.js';
import {VirFilesDocument} from './vir-files-document.element.js';
import {VirFilesTree} from './vir-files-tree.element.js';

const treeToggleIcon = createSizedIcon(LucidePanelLeftIcon, 14);
const closeIcon = createSizedIcon(LucideXIcon, 14);
const visibleFolderKeysByExpansion = new WeakMap<ReadonlyArray<string>, string>();

type FilesHost = InstanceType<typeof VirPaneFiles>;
type FilesUpdateState = (newState: Partial<FilesHost['instanceState']>) => void;

/**
 * A folder's file tree beside tabs of the files picked in it, like VS Code's editor: a file opens
 * in the preview tab until it is edited or double-clicked. While shown, it polls the tree for
 * changes on disk.
 */
export const VirPaneFiles = defineAppElement<{
    folder: string;
    tabId: string;
    tabState: Readonly<FilesTabState>;
    isShown: boolean;
    isMobile: boolean;
}>()({
    tagName: 'vir-pane-files',
    events: {
        tabStateChange: defineElementEvent<Partial<FilesTabState>>(),
    },
    state() {
        return {
            tree: undefined as FileTree | undefined,
            treeProblem: undefined as string | undefined,
            /** The folder and visible folders the tree was last read for. */
            treeRequestKey: '',
            pendingTreeRead: undefined as object | undefined,
            /** Open files whose tab last reported unsaved edits. */
            dirtyPaths: [] as ReadonlyArray<string>,
            /** On mobile the tree takes the whole pane, so it is shown instead of the file. */
            isMobileTreeShown: false,
            isDark: isDarkMode(),
            stopThemeListener: undefined as (() => void) | undefined,
            pollHandle: undefined as ReturnType<typeof setInterval> | undefined,
        };
    },
    init({host, updateState}) {
        updateState({
            stopThemeListener: listenToDarkMode((isDark) => {
                updateState({
                    isDark,
                });
            }),
            pollHandle: setInterval(
                async () => {
                    if (
                        !host.instanceInputs.isShown ||
                        document.hidden ||
                        /** The `display: contents` host has no box, so it never counts as visible. */
                        !host.shadowRoot.querySelector('.files')?.checkVisibility() ||
                        host.instanceState.pendingTreeRead
                    ) {
                        return;
                    }
                    await refreshTree({
                        host,
                        updateState,
                    });
                },
                convertDuration(
                    {
                        seconds: 2,
                    },
                    {
                        milliseconds: true,
                    },
                ).milliseconds,
            ),
        });
    },
    cleanup({state, updateState, host}) {
        state.stopThemeListener?.();
        /** A remount starts each file as saved, so the edits are gone either way. */
        unsavedPathsByTabId.delete(host.instanceInputs.tabId);
        clearInterval(state.pollHandle);
        /** A remount reads the tree again rather than trusting a read it may have left. */
        updateState({
            treeRequestKey: '',
            pendingTreeRead: undefined,
            pollHandle: undefined,
        });
    },
    styles: css`
        :host {
            display: contents;
        }

        .files {
            position: absolute;
            inset: 0;
            display: flex;
            flex-direction: column;
            overflow: hidden;
        }

        ${VirSidebarLayout} {
            flex-grow: 1;
        }

        .tree {
            display: flex;
            flex-direction: column;
            min-height: 0;
            border-right: 1px solid ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
        }

        .stage {
            position: absolute;
            inset: 0;
            display: flex;
            flex-direction: column;
            min-width: 0;
        }

        .stage > ${VirFilesTree} {
            flex-grow: 1;
        }

        .strip {
            display: flex;
            flex-shrink: 0;
            align-items: stretch;
            gap: 4px;
            min-height: 32px;
            padding-left: 6px;
            border-bottom: 1px solid
                ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};

            & > ${ViraButton} {
                align-self: center;
            }
        }

        .file-tabs {
            display: flex;
            flex-grow: 1;
            min-width: 0;
            overflow-x: auto;
            scrollbar-width: none;
        }

        .file-tab {
            display: flex;
            flex-shrink: 0;
            align-items: center;
            gap: 6px;
            padding: 0 4px 0 10px;
            border-left: 1px solid ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
            cursor: pointer;
            font-size: 12px;
            white-space: nowrap;
            user-select: none;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};

            &:last-child {
                border-right: 1px solid
                    ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
            }

            &:hover {
                background-color: ${viraThemeByKeys.grey['behind-bg'].invisible.background.value};
            }

            &[data-active] {
                color: ${viraThemeByKeys.grey.foreground.body.foreground.value};
                box-shadow: inset 0 -2px 0 ${viraThemeByKeys.blue.foreground.body.foreground.value};
            }

            &[data-preview] .file-tab-name {
                font-style: italic;
            }

            & .file-icon {
                flex-shrink: 0;
                width: 16px;
                height: 16px;
            }
        }

        .file-tab-close {
            display: flex;
            flex-shrink: 0;
            align-items: center;
            justify-content: center;
            width: 20px;
            height: 20px;
            padding: 0;
            appearance: none;
            border: none;
            border-radius: 3px;
            background: none;
            cursor: pointer;
            color: inherit;

            &:hover {
                background-color: ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
            }

            & ${ViraIcon} {
                visibility: hidden;
            }
        }

        .file-tab:hover
            .file-tab-close
            ${ViraIcon},
            .file-tab[data-active]
            .file-tab-close
            ${ViraIcon} {
            visibility: visible;
        }

        .dirty-dot {
            display: none;
            width: 8px;
            height: 8px;
            border-radius: 50%;
            background-color: currentColor;
        }

        /** Like VS Code, an unsaved file's close button is a dot until the pointer is on it. */
        .file-tab[data-dirty] .file-tab-close:not(:hover) {
            & ${ViraIcon} {
                display: none;
            }

            & .dirty-dot {
                display: block;
            }
        }

        .documents {
            display: flex;
            flex-direction: column;
            flex-grow: 1;
            min-height: 0;

            &[hidden] {
                display: none;
            }
        }

        .message {
            display: flex;
            flex-grow: 1;
            align-items: center;
            justify-content: center;
            padding: 16px;
            font-size: 13px;
            text-align: center;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }
    `,
    render({inputs, state, updateState, dispatch, events, host}) {
        const tabs = resolveFileTabs(inputs.tabState);
        const openPath = tabs.openPath;
        const visibleFolderKey = getOrSetFromMap(
            visibleFolderKeysByExpansion,
            inputs.tabState.expandedPaths,
            () => toVisibleFolderPaths(inputs.tabState.expandedPaths).join('\0'),
        );
        const treeRequestKey = `${inputs.folder}\0${visibleFolderKey}`;
        if (treeRequestKey !== state.treeRequestKey) {
            const isNewFolder = !state.treeRequestKey.startsWith(`${inputs.folder}\0`);
            updateState({
                treeRequestKey,
                ...(isNewFolder
                    ? {
                          tree: undefined,
                          treeProblem: undefined,
                      }
                    : {}),
            });
            void refreshTree({
                host,
                updateState,
            });
        }

        const unsavedPaths = tabs.tabPaths.filter((path) => state.dirtyPaths.includes(path));
        if (unsavedPaths.length) {
            unsavedPathsByTabId.set(inputs.tabId, unsavedPaths);
        } else {
            unsavedPathsByTabId.delete(inputs.tabId);
        }
        const isTreeShown = inputs.isMobile
            ? !openPath || state.isMobileTreeShown
            : !inputs.tabState.isTreeHidden;

        function changeTabState(change: Partial<FilesTabState>) {
            dispatch(
                new events.tabStateChange({
                    detail: change,
                }),
            );
        }

        function showFile(path: string, isPinned: boolean) {
            updateState({
                isMobileTreeShown: false,
            });
            changeTabState({
                ...openFileTab({
                    tabs,
                    path,
                    isPinned,
                }),
                expandedPaths: removeDuplicates([
                    ...inputs.tabState.expandedPaths,
                    ...toAncestorPaths(path),
                ]),
            });
        }

        function closeTab(path: string) {
            if (unsavedPaths.includes(path) && !confirmDiscard([path])) {
                return;
            }
            updateState({
                dirtyPaths: state.dirtyPaths.filter((dirtyPath) => dirtyPath !== path),
            });
            changeTabState(
                closeFileTab({
                    tabs,
                    path,
                }),
            );
        }

        async function renamePath({path, name}: Readonly<{path: string; name: string}>) {
            const movedUnsavedPaths = unsavedPaths.filter((unsavedPath) => {
                return isAtOrInside({
                    path: unsavedPath,
                    parentPath: path,
                });
            });
            /** Each file's edits live in an element for its path, which the rename replaces. */
            if (movedUnsavedPaths.length && !confirmDiscard(movedUnsavedPaths)) {
                return;
            }
            const {folder} = inputs;
            try {
                const renamed = await filesClient.call('renamePath', {
                    folder,
                    path,
                    name,
                });
                if (host.instanceInputs.folder !== folder) {
                    return;
                }
                function move(oldPath: string) {
                    return movePath({
                        path: oldPath,
                        fromPath: path,
                        toPath: renamed.path,
                    });
                }
                const current = resolveFileTabs(host.instanceInputs.tabState);
                updateState({
                    dirtyPaths: host.instanceState.dirtyPaths.filter((dirtyPath) => {
                        return !isAtOrInside({
                            path: dirtyPath,
                            parentPath: path,
                        });
                    }),
                });
                changeTabState({
                    openPath: move(current.openPath),
                    tabPaths: removeDuplicates(current.tabPaths.map(move)),
                    previewPath: move(current.previewPath),
                    expandedPaths: host.instanceInputs.tabState.expandedPaths.map(move),
                });
                await refreshTree({
                    host,
                    updateState,
                });
            } catch (error) {
                globalThis.alert(
                    `Couldn't rename ${splitFilePath(path).name}: ${extractErrorMessage(error)}`,
                );
            }
        }

        function renderFileTab(path: string) {
            const name = splitFilePath(path).name;
            return html`
                <div
                    class="file-tab"
                    role="tab"
                    tabindex="0"
                    aria-selected=${path === openPath}
                    ?data-active=${path === openPath}
                    ?data-preview=${path === tabs.previewPath}
                    ?data-dirty=${unsavedPaths.includes(path)}
                    ${tooltip(path)}
                    ${listen('click', () => {
                        showFile(path, false);
                    })}
                    ${listen('dblclick', () => {
                        showFile(path, true);
                    })}
                    ${listen('mousedown', (event) => {
                        /** Keeps a middle press from starting the browser's autoscroll. */
                        if (event.button === 1) {
                            event.preventDefault();
                        }
                    })}
                    ${listen('auxclick', (event) => {
                        if (event.button === 1) {
                            closeTab(path);
                        }
                    })}
                    ${listen('keydown', (event) => {
                        if (
                            event.target === event.currentTarget &&
                            [
                                'Enter',
                                ' ',
                            ].includes(event.key)
                        ) {
                            event.preventDefault();
                            showFile(path, false);
                        }
                    })}
                >
                    <img class="file-icon" src=${toFileIconUrl(path)} alt="" />
                    <span class="file-tab-name">${name}</span>
                    <button
                        type="button"
                        class="file-tab-close"
                        aria-label=${`Close ${name}`}
                        ${listen('click', (event) => {
                            event.stopPropagation();
                            closeTab(path);
                        })}
                        ${listen('dblclick', (event) => {
                            event.stopPropagation();
                        })}
                    >
                        <span class="dirty-dot"></span>
                        <${ViraIcon.assign({
                            icon: closeIcon,
                        })}></${ViraIcon}>
                    </button>
                </div>
            `;
        }

        const treeTemplate = html`
            <${VirFilesTree.assign({
                folder: inputs.folder,
                tree: state.tree,
                treeProblem: state.treeProblem,
                expandedPaths: inputs.tabState.expandedPaths,
                openPath,
            })}
                class="tree"
                slot=${inputs.isMobile
                    ? nothing
                    : VirSidebarLayout.slotNames['vir-sidebar-layout-sidebar']}
                ${listen(VirFilesTree.events.folderToggle, (event) => {
                    changeTabState({
                        expandedPaths: inputs.tabState.expandedPaths.includes(event.detail)
                            ? inputs.tabState.expandedPaths.filter((path) => path !== event.detail)
                            : [
                                  ...inputs.tabState.expandedPaths,
                                  event.detail,
                              ],
                    });
                })}
                ${listen(VirFilesTree.events.fileOpen, (event) => {
                    showFile(event.detail, false);
                })}
                ${listen(VirFilesTree.events.filePin, (event) => {
                    showFile(event.detail, true);
                })}
                ${listen(VirFilesTree.events.pathRename, async (event) => {
                    await renamePath(event.detail);
                })}
            ></${VirFilesTree}>
        `;

        const isMobileTreeOnly = inputs.isMobile && isTreeShown;

        return html`
            <div class="files">
                <${VirSidebarLayout.assign({
                    widthSetting: filesTreeWidth,
                    isSidebarHidden: inputs.isMobile || !isTreeShown,
                })}>
                    ${isTreeShown && !inputs.isMobile ? treeTemplate : nothing}
                    <div class="stage">
                        <div class="strip">
                            <${ViraButton.assign({
                                icon: treeToggleIcon,
                                buttonSize: ViraSize.Small,
                                buttonEmphasis: ViraEmphasis.Subtle,
                                color: isTreeShown ? ViraColorVariant.Info : ViraColorVariant.Plain,
                            })}
                                ${tooltip(
                                    isTreeShown ? 'Hide the file tree' : 'Show the file tree',
                                )}
                                ${listen('click', () => {
                                    if (inputs.isMobile) {
                                        updateState({
                                            isMobileTreeShown: !state.isMobileTreeShown,
                                        });
                                    } else {
                                        changeTabState({
                                            isTreeHidden: !inputs.tabState.isTreeHidden,
                                        });
                                    }
                                })}
                            ></${ViraButton}>
                            <div class="file-tabs" role="tablist">
                                ${tabs.tabPaths.map(renderFileTab)}
                            </div>
                        </div>
                        ${isMobileTreeOnly ? treeTemplate : nothing}
                        <div class="documents" ?hidden=${isMobileTreeOnly}>
                            ${openPath
                                ? nothing
                                : html`
                                      <div class="message">Pick a file from the tree.</div>
                                  `}
                            ${repeat(
                                tabs.tabPaths,
                                (path) => `${inputs.folder}\0${path}`,
                                (path) => {
                                    return html`
                                        <${VirFilesDocument.assign({
                                            folder: inputs.folder,
                                            path,
                                            isShown:
                                                inputs.isShown &&
                                                path === openPath &&
                                                !isMobileTreeOnly,
                                            isDark: state.isDark,
                                            isPreviewShown: inputs.tabState.isPreviewShown,
                                            isSoftWrapped: inputs.tabState.isSoftWrapped,
                                            isKnownDirty: state.dirtyPaths.includes(path),
                                        })}
                                            ?hidden=${path !== openPath}
                                            ${listen(
                                                VirFilesDocument.events.tabStateChange,
                                                (event) => {
                                                    changeTabState(event.detail);
                                                },
                                            )}
                                            ${listen(
                                                VirFilesDocument.events.folderReveal,
                                                (event) => {
                                                    if (inputs.isMobile) {
                                                        updateState({
                                                            isMobileTreeShown: true,
                                                        });
                                                    }
                                                    changeTabState({
                                                        isTreeHidden: false,
                                                        expandedPaths: removeDuplicates([
                                                            ...inputs.tabState.expandedPaths,
                                                            ...toAncestorPaths(event.detail),
                                                            event.detail,
                                                        ]),
                                                    });
                                                },
                                            )}
                                            ${listen(
                                                VirFilesDocument.events.dirtyChange,
                                                (event) => {
                                                    const otherPaths =
                                                        host.instanceState.dirtyPaths.filter(
                                                            (dirtyPath) => dirtyPath !== path,
                                                        );
                                                    updateState({
                                                        dirtyPaths: event.detail
                                                            ? [
                                                                  ...otherPaths,
                                                                  path,
                                                              ]
                                                            : otherPaths,
                                                    });
                                                    const current = resolveFileTabs(
                                                        host.instanceInputs.tabState,
                                                    );
                                                    /** Like VS Code, editing a preview tab keeps it. */
                                                    if (
                                                        event.detail &&
                                                        current.previewPath === path
                                                    ) {
                                                        changeTabState({
                                                            ...current,
                                                            previewPath: '',
                                                        });
                                                    }
                                                },
                                            )}
                                        ></${VirFilesDocument}>
                                    `;
                                },
                            )}
                        </div>
                    </div>
                </${VirSidebarLayout}>
            </div>
        `;
    },
});

/** Re-reads every folder the tree shows, dropping the answer if a newer read started meanwhile. */
async function refreshTree({
    host,
    updateState,
}: Readonly<{host: FilesHost; updateState: FilesUpdateState}>) {
    const folder = host.instanceInputs.folder;
    const read = {};
    updateState({
        pendingTreeRead: read,
    });
    try {
        const tree = await filesClient.call('readTree', {
            folder,
            paths: toVisibleFolderPaths(host.instanceInputs.tabState.expandedPaths),
        });
        if (host.instanceState.pendingTreeRead === read && host.instanceInputs.folder === folder) {
            updateState({
                tree,
                treeProblem: undefined,
            });
        }
    } catch (error) {
        if (host.instanceState.pendingTreeRead === read && host.instanceInputs.folder === folder) {
            updateState({
                treeProblem: extractErrorMessage(error),
            });
        }
    } finally {
        if (host.instanceState.pendingTreeRead === read) {
            updateState({
                pendingTreeRead: undefined,
            });
        }
    }
}
