import {
    splitFilePath,
    toAncestorPaths,
    ViewerFileType,
    type FilesTabState,
} from '@agent-storm/common';
import {
    defineAppElement,
    isDarkMode,
    listenToDarkMode,
    VirSidebarLayout,
} from '@agent-storm/core/frontend';
import {
    buildMarkdownDocument,
    viewerFrameSandboxes,
} from '@agent-storm/plugin-build/src/util/viewer-document.js';
import {
    extractErrorMessage,
    extractExtension,
    getOrSetFromMap,
    removeDuplicates,
} from '@augment-vir/common';
import {convertDuration} from 'date-vir';
import {css, defineElementEvent, html, listen, nothing, type HtmlInterpolation} from 'element-vir';
import {
    createSizedIcon,
    LucideCodeIcon,
    LucideEyeIcon,
    LucidePanelLeftIcon,
    LucideSaveIcon,
    LucideTextWrapIcon,
    tooltip,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraSize,
    viraThemeByKeys,
} from 'vira';
import {
    FileContentKind,
    FileReadStatus,
    FileWriteStatus,
    type FileContents,
    type FileTree,
} from '../../files-api.js';
import {toVisibleFolderPaths} from '../../util/file-tree-rows.js';
import {filesClient} from '../../util/files-client.js';
import {filesTreeWidth} from '../../util/files-memory.js';
import {confirmDiscard, unsavedPathsByTabId} from '../../util/unsaved-tabs.js';
import {VirFilesEditor, type EditorDocument} from './vir-files-editor.element.js';
import {VirFilesTree} from './vir-files-tree.element.js';

const treeToggleIcon = createSizedIcon(LucidePanelLeftIcon, 14);
const previewIcon = createSizedIcon(LucideEyeIcon, 14);
const sourceIcon = createSizedIcon(LucideCodeIcon, 14);
const softWrapIcon = createSizedIcon(LucideTextWrapIcon, 14);
const saveIcon = createSizedIcon(LucideSaveIcon, 14);
const visibleFolderKeysByExpansion = new WeakMap<ReadonlyArray<string>, string>();

enum PreviewKind {
    Markdown = 'markdown',
    Html = 'html',
    Svg = 'svg',
}

const previewKindsByExtension: Readonly<Record<string, PreviewKind>> = {
    '.htm': PreviewKind.Html,
    '.html': PreviewKind.Html,
    '.markdown': PreviewKind.Markdown,
    '.md': PreviewKind.Markdown,
    '.svg': PreviewKind.Svg,
};

const previewRenderers: Readonly<Record<PreviewKind, (text: string) => HtmlInterpolation>> = {
    [PreviewKind.Markdown](text) {
        return html`
            <iframe
                class="preview-frame"
                sandbox=${viewerFrameSandboxes[ViewerFileType.Markdown]}
                srcdoc=${buildMarkdownDocument(text)}
            ></iframe>
        `;
    },
    [PreviewKind.Html](text) {
        return html`
            <iframe
                class="preview-frame"
                sandbox=${viewerFrameSandboxes[ViewerFileType.Html]}
                srcdoc=${text}
            ></iframe>
        `;
    },
    [PreviewKind.Svg](text) {
        return html`
            <div class="image-frame">
                <img src=${`data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`} alt="" />
            </div>
        `;
    },
};

const statusMessages: Readonly<Record<FileReadStatus, string>> = {
    [FileReadStatus.Loaded]: '',
    [FileReadStatus.Unchanged]: '',
    [FileReadStatus.NotFound]: 'This file no longer exists.',
    [FileReadStatus.NotAFile]: 'This path is not a file.',
    [FileReadStatus.Binary]: "This file isn't text or an image, so there's nothing to show.",
    [FileReadStatus.TooLarge]: 'This file is too large to open.',
};

function isEditable(contents: Readonly<FileContents> | undefined): contents is FileContents {
    return contents?.status === FileReadStatus.Loaded && contents.kind === FileContentKind.Text;
}

function isSaveShortcut(event: Readonly<KeyboardEvent>) {
    return (
        (event.metaKey || event.ctrlKey) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === 's'
    );
}

type FilesHost = InstanceType<typeof VirPaneFiles>;
type FilesUpdateState = (newState: Partial<FilesHost['instanceState']>) => void;

/**
 * A folder's file tree beside an editor for the picked file. While shown, it polls for changes on
 * disk. An unedited file follows those changes, and an edited one asks whether to reload or
 * overwrite.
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
            /** The open file and the folder it is in, which `file` and `fileProblem` belong to. */
            fileTarget: undefined as
                | Readonly<{
                      folder: string;
                      path: string;
                  }>
                | undefined,
            /** The file as last read from or saved to disk. */
            file: undefined as FileContents | undefined,
            fileProblem: undefined as string | undefined,
            pendingFileRead: undefined as object | undefined,
            /** What the editor holds, which differs from `file.text` while there are unsaved edits. */
            editorText: '',
            editorDocument: undefined as EditorDocument | undefined,
            /** A newer copy on disk that the unsaved edits were not made against. */
            conflict: undefined as FileContents | undefined,
            isSaving: false,
            saveProblem: undefined as string | undefined,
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
                        !host.shadowRoot.querySelector('.files')?.checkVisibility()
                    ) {
                        return;
                    }
                    await Promise.all([
                        host.instanceState.pendingTreeRead
                            ? undefined
                            : refreshTree({
                                  host,
                                  updateState,
                              }),
                        host.instanceState.isSaving || host.instanceState.pendingFileRead
                            ? undefined
                            : refreshFile({
                                  host,
                                  updateState,
                                  isForced: false,
                              }),
                    ]);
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
        /** A remount starts with the file as saved, so the edits are gone either way. */
        unsavedPathsByTabId.delete(host.instanceInputs.tabId);
        clearInterval(state.pollHandle);
        /** A remount starts both reads again rather than trusting a target they may have left. */
        updateState({
            treeRequestKey: '',
            pendingTreeRead: undefined,
            pendingFileRead: undefined,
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

        .toolbar {
            display: flex;
            flex-shrink: 0;
            align-items: center;
            gap: 4px;
            min-height: 26px;
            padding: 4px 6px;
            border-bottom: 1px solid
                ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
        }

        .breadcrumbs {
            display: flex;
            flex-grow: 1;
            align-items: center;
            min-width: 0;
            overflow: hidden;
            font-size: 12px;
            white-space: nowrap;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .crumb {
            flex-shrink: 1;
            min-width: 0;
            padding: 2px 3px;
            overflow: hidden;
            text-overflow: ellipsis;
            appearance: none;
            border: none;
            border-radius: 3px;
            background: none;
            cursor: pointer;
            font: inherit;
            color: inherit;

            &:hover {
                background-color: ${viraThemeByKeys.grey['behind-bg'].invisible.background.value};
            }
        }

        .crumb-file {
            flex-shrink: 0;
            padding: 2px 3px;
            color: ${viraThemeByKeys.grey.foreground.body.foreground.value};
        }

        .dirty-mark {
            flex-shrink: 0;
            color: ${viraThemeByKeys.grey.foreground.body.foreground.value};
        }

        .banner {
            display: flex;
            flex-shrink: 0;
            flex-wrap: wrap;
            align-items: center;
            gap: 8px;
            padding: 6px 8px;
            font-size: 12px;
            background-color: ${viraThemeByKeys.yellow['behind-bg'].decoration.background.value};

            & span {
                flex-grow: 1;
            }
        }

        .error-banner {
            flex-shrink: 0;
            padding: 6px 8px;
            font-size: 12px;
            color: ${viraThemeByKeys.red.foreground.body.foreground.value};
        }

        ${VirFilesEditor} {
            flex-grow: 1;
        }

        .preview-frame {
            flex-grow: 1;
            border: none;
            background: white;
        }

        .image-frame {
            display: flex;
            flex-grow: 1;
            align-items: center;
            justify-content: center;
            min-height: 0;
            padding: 12px;
            overflow: auto;

            & img {
                max-width: 100%;
                max-height: 100%;
                object-fit: contain;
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
        const openPath = inputs.tabState.openPath;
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
        if (state.fileTarget?.folder !== inputs.folder || state.fileTarget.path !== openPath) {
            updateState({
                fileTarget: {
                    folder: inputs.folder,
                    path: openPath,
                },
                file: undefined,
                fileProblem: undefined,
                editorText: '',
                editorDocument: undefined,
                conflict: undefined,
                saveProblem: undefined,
            });
            if (openPath) {
                void refreshFile({
                    host,
                    updateState,
                    isForced: true,
                });
            }
        }

        const file = state.file;
        const isDirty = isEditable(file) && state.editorText !== file.text;
        if (isDirty) {
            unsavedPathsByTabId.set(inputs.tabId, openPath);
        } else {
            unsavedPathsByTabId.delete(inputs.tabId);
        }
        const previewKind =
            previewKindsByExtension[extractExtension(openPath).extension.toLowerCase()];
        const isPreviewShown = !!previewKind && inputs.tabState.isPreviewShown;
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

        function openFile(path: string) {
            if (path !== openPath && isDirty && !confirmDiscard(openPath)) {
                return;
            }
            updateState({
                isMobileTreeShown: false,
            });
            changeTabState({
                openPath: path,
                expandedPaths: removeDuplicates([
                    ...inputs.tabState.expandedPaths,
                    ...toAncestorPaths(path),
                ]),
            });
        }

        async function save(isOverwrite: boolean) {
            if (!isEditable(file) || state.isSaving || (!isDirty && !isOverwrite)) {
                return;
            }
            const {folder} = inputs;
            const text = state.editorText;
            updateState({
                isSaving: true,
                /** A poll started before the save can still return the old disk text after it. */
                pendingFileRead: undefined,
                saveProblem: undefined,
            });
            try {
                const result = await filesClient.call('writeFile', {
                    folder,
                    path: openPath,
                    text,
                    knownModifiedAtMs: file.modifiedAtMs,
                    isOverwrite,
                });
                if (
                    !isSameTarget(host, {
                        folder,
                        path: openPath,
                    })
                ) {
                    return;
                }
                if (result.status === FileWriteStatus.Saved) {
                    updateState({
                        file: {
                            ...file,
                            text,
                            modifiedAtMs: result.modifiedAtMs,
                        },
                        conflict: undefined,
                    });
                } else {
                    const disk = await filesClient.call('readFile', {
                        folder,
                        path: openPath,
                        knownModifiedAtMs: 0,
                    });
                    if (
                        isSameTarget(host, {
                            folder,
                            path: openPath,
                        })
                    ) {
                        updateState({
                            conflict: disk,
                        });
                    }
                }
            } catch (error) {
                updateState({
                    saveProblem: `Couldn't save: ${extractErrorMessage(error)}`,
                });
            } finally {
                updateState({
                    isSaving: false,
                });
            }
        }

        function renderBreadcrumbs() {
            if (!openPath) {
                return html`
                    <span class="breadcrumbs"></span>
                `;
            }
            return html`
                <span class="breadcrumbs">
                    ${toAncestorPaths(openPath).map((folderPath) => {
                        return html`
                            <button
                                type="button"
                                class="crumb"
                                ${tooltip(`Show ${folderPath} in the tree`)}
                                ${listen('click', () => {
                                    if (inputs.isMobile) {
                                        updateState({
                                            isMobileTreeShown: true,
                                        });
                                    }
                                    changeTabState({
                                        isTreeHidden: false,
                                        expandedPaths: removeDuplicates([
                                            ...inputs.tabState.expandedPaths,
                                            ...toAncestorPaths(folderPath),
                                            folderPath,
                                        ]),
                                    });
                                })}
                            >
                                ${splitFilePath(folderPath).name}
                            </button>
                            <span>/</span>
                        `;
                    })}
                    <span class="crumb-file">${splitFilePath(openPath).name}</span>
                    ${isDirty
                        ? html`
                              <span class="dirty-mark" ${tooltip('Unsaved changes')}>●</span>
                          `
                        : nothing}
                </span>
            `;
        }

        function renderToolbar() {
            const hasText = isEditable(file);
            return html`
                <div class="toolbar">
                    <${ViraButton.assign({
                        icon: treeToggleIcon,
                        buttonSize: ViraSize.Small,
                        buttonEmphasis: ViraEmphasis.Subtle,
                        color: isTreeShown ? ViraColorVariant.Info : ViraColorVariant.Plain,
                    })}
                        ${tooltip(isTreeShown ? 'Hide the file tree' : 'Show the file tree')}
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
                    ${renderBreadcrumbs()}
                    ${hasText && previewKind
                        ? html`
                              <${ViraButton.assign({
                                  icon: isPreviewShown ? sourceIcon : previewIcon,
                                  buttonSize: ViraSize.Small,
                                  buttonEmphasis: ViraEmphasis.Subtle,
                                  color: ViraColorVariant.Plain,
                              })}
                                  ${tooltip(
                                      isPreviewShown ? 'Edit the source' : 'Show it rendered',
                                  )}
                                  ${listen('click', () => {
                                      changeTabState({
                                          isPreviewShown: !isPreviewShown,
                                      });
                                  })}
                              ></${ViraButton}>
                          `
                        : nothing}
                    ${hasText && !isPreviewShown
                        ? html`
                              <${ViraButton.assign({
                                  icon: softWrapIcon,
                                  buttonSize: ViraSize.Small,
                                  buttonEmphasis: ViraEmphasis.Subtle,
                                  color: inputs.tabState.isSoftWrapped
                                      ? ViraColorVariant.Info
                                      : ViraColorVariant.Plain,
                              })}
                                  ${tooltip(
                                      inputs.tabState.isSoftWrapped
                                          ? 'Long lines wrap. Click to scroll them sideways instead.'
                                          : 'Long lines scroll sideways. Click to wrap them.',
                                  )}
                                  ${listen('click', () => {
                                      changeTabState({
                                          isSoftWrapped: !inputs.tabState.isSoftWrapped,
                                      });
                                  })}
                              ></${ViraButton}>
                          `
                        : nothing}
                    ${hasText
                        ? html`
                              <${ViraButton.assign({
                                  icon: saveIcon,
                                  buttonSize: ViraSize.Small,
                                  buttonEmphasis: ViraEmphasis.Subtle,
                                  color: ViraColorVariant.Plain,
                                  isDisabled: !isDirty || state.isSaving,
                              })}
                                  ${tooltip('Save (⌘S)')}
                                  ${listen('click', async () => {
                                      await save(false);
                                  })}
                              ></${ViraButton}>
                          `
                        : nothing}
                </div>
            `;
        }

        function renderBanners() {
            const conflict = state.conflict;
            return html`
                ${conflict
                    ? html`
                          <div class="banner">
                              <span>
                                  ${conflict.status === FileReadStatus.NotFound
                                      ? 'This file was deleted on disk, but you have unsaved changes.'
                                      : 'This file changed on disk, but you have unsaved changes.'}
                              </span>
                              ${isEditable(conflict)
                                  ? html`
                                        <${ViraButton.assign({
                                            text: 'Reload',
                                            buttonSize: ViraSize.Small,
                                        })}
                                            ${tooltip(
                                                'Discard your changes and load the file from disk',
                                            )}
                                            ${listen('click', () => {
                                                loadIntoEditor({
                                                    host,
                                                    updateState,
                                                    file: conflict,
                                                });
                                            })}
                                        ></${ViraButton}>
                                    `
                                  : nothing}
                              <${ViraButton.assign({
                                  text: 'Overwrite',
                                  buttonSize: ViraSize.Small,
                                  isDisabled: state.isSaving,
                              })}
                                  ${tooltip('Save your changes over the file on disk')}
                                  ${listen('click', async () => {
                                      await save(true);
                                  })}
                              ></${ViraButton}>
                          </div>
                      `
                    : nothing}
                ${state.saveProblem
                    ? html`
                          <div class="error-banner">${state.saveProblem}</div>
                      `
                    : nothing}
            `;
        }

        function renderFile() {
            if (!openPath) {
                return html`
                    <div class="message">Pick a file from the tree.</div>
                `;
            } else if (state.fileProblem) {
                return html`
                    <div class="message">${state.fileProblem}</div>
                `;
            } else if (!file) {
                return html`
                    <div class="message">Loading…</div>
                `;
            } else if (file.status !== FileReadStatus.Loaded) {
                return html`
                    <div class="message">${statusMessages[file.status]}</div>
                `;
            } else if (file.kind === FileContentKind.Image) {
                return html`
                    <div class="image-frame">
                        <img src=${`data:${file.mimeType};base64,${file.contentBase64}`} alt="" />
                    </div>
                `;
            } else if (previewKind && isPreviewShown) {
                return previewRenderers[previewKind](state.editorText);
            } else {
                return state.editorDocument
                    ? html`
                          <${VirFilesEditor.assign({
                              document: state.editorDocument,
                              isDark: state.isDark,
                              isSoftWrapped: inputs.tabState.isSoftWrapped,
                          })}
                              ${listen(VirFilesEditor.events.textChange, (event) => {
                                  updateState({
                                      editorText: event.detail,
                                  });
                              })}
                          ></${VirFilesEditor}>
                      `
                    : nothing;
            }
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
                    openFile(event.detail);
                })}
            ></${VirFilesTree}>
        `;

        return html`
            <div
                class="files"
                ${listen('keydown', async (event) => {
                    if (isSaveShortcut(event)) {
                        event.preventDefault();
                        await save(false);
                    }
                })}
            >
                <${VirSidebarLayout.assign({
                    widthSetting: filesTreeWidth,
                    isSidebarHidden: inputs.isMobile || !isTreeShown,
                })}>
                    ${isTreeShown && !inputs.isMobile ? treeTemplate : nothing}
                    <div class="stage">
                        ${renderToolbar()}
                        ${inputs.isMobile && isTreeShown
                            ? treeTemplate
                            : html`
                                  ${renderBanners()} ${renderFile()}
                              `}
                    </div>
                </${VirSidebarLayout}>
            </div>
        `;
    },
});

function isSameTarget(host: FilesHost, {folder, path}: Readonly<{folder: string; path: string}>) {
    return host.instanceInputs.folder === folder && host.instanceInputs.tabState.openPath === path;
}

/** Puts a file read from disk in the editor, replacing whatever it held. */
function loadIntoEditor({
    host,
    updateState,
    file,
}: Readonly<{
    host: FilesHost;
    updateState: FilesUpdateState;
    file: FileContents;
}>) {
    updateState({
        file,
        conflict: undefined,
        fileProblem: undefined,
        editorText: file.text,
        editorDocument: {
            path: host.instanceInputs.tabState.openPath,
            text: file.text,
            revision: (host.instanceState.editorDocument?.revision ?? 0) + 1,
        },
    });
}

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

/**
 * Reads the open file again. An unforced read skips a file whose modification time hasn't moved.
 * Disk changes replace an unedited file, and become a conflict for an edited one unless the disk
 * now holds exactly the edited text.
 */
async function refreshFile({
    host,
    updateState,
    isForced,
}: Readonly<{
    host: FilesHost;
    updateState: FilesUpdateState;
    isForced: boolean;
}>) {
    const folder = host.instanceInputs.folder;
    const path = host.instanceInputs.tabState.openPath;
    if (!path) {
        return;
    }
    const read = {};
    updateState({
        pendingFileRead: read,
    });
    const isEdited =
        isEditable(host.instanceState.file) &&
        host.instanceState.editorText !== host.instanceState.file.text;
    const known = isEdited
        ? (host.instanceState.conflict ?? host.instanceState.file)
        : host.instanceState.file;
    try {
        const result = await filesClient.call('readFile', {
            folder,
            path,
            knownModifiedAtMs: isForced || !known ? 0 : known.modifiedAtMs,
        });
        if (
            host.instanceState.pendingFileRead !== read ||
            !isSameTarget(host, {
                folder,
                path,
            })
        ) {
            return;
        }
        const {file, editorText} = host.instanceState;
        const isDirty = isEditable(file) && editorText !== file.text;
        if (result.status === FileReadStatus.Unchanged) {
            if (host.instanceState.fileProblem) {
                updateState({
                    fileProblem: undefined,
                });
            }
        } else if (!isDirty) {
            if (isEditable(result)) {
                loadIntoEditor({
                    host,
                    updateState,
                    file: result,
                });
            } else {
                updateState({
                    file: result,
                    fileProblem: undefined,
                    editorDocument: undefined,
                });
            }
        } else if (isEditable(result) && result.text === editorText) {
            updateState({
                file: result,
                conflict: undefined,
            });
        } else {
            updateState({
                conflict: result,
            });
        }
    } catch (error) {
        if (
            host.instanceState.pendingFileRead === read &&
            isSameTarget(host, {
                folder,
                path,
            })
        ) {
            updateState({
                fileProblem: extractErrorMessage(error),
            });
        }
    } finally {
        if (host.instanceState.pendingFileRead === read) {
            updateState({
                pendingFileRead: undefined,
            });
        }
    }
}
