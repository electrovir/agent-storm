import {
    splitFilePath,
    toAncestorPaths,
    ViewerFileType,
    type FilesTabState,
} from '@agent-storm/common';
import {defineAppElement, logDebug} from '@agent-storm/core/frontend';
import {
    buildMarkdownDocument,
    viewerFrameSandboxes,
} from '@agent-storm/plugin-build/src/util/viewer-document.js';
import {extractErrorMessage, extractExtension} from '@augment-vir/common';
import {convertDuration} from 'date-vir';
import {css, defineElementEvent, html, listen, nothing, type HtmlInterpolation} from 'element-vir';
import {
    createSizedIcon,
    LucideCodeIcon,
    LucideEyeIcon,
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
} from '../../files-api.js';
import {filesClient} from '../../util/files-client.js';
import {VirFilesEditor, type EditorDocument} from './vir-files-editor.element.js';

const previewIcon = createSizedIcon(LucideEyeIcon, 14);
const sourceIcon = createSizedIcon(LucideCodeIcon, 14);
const softWrapIcon = createSizedIcon(LucideTextWrapIcon, 14);
const saveIcon = createSizedIcon(LucideSaveIcon, 14);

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

type DocumentHost = InstanceType<typeof VirFilesDocument>;
type DocumentUpdateState = (newState: Partial<DocumentHost['instanceState']>) => void;

/**
 * One open file of a Files tab, with its toolbar. While shown, it polls for changes on disk. An
 * unedited file follows those changes, and an edited one asks whether to reload or overwrite.
 */
export const VirFilesDocument = defineAppElement<{
    folder: string;
    /** Folder-relative path. Another file needs another element. */
    path: string;
    isShown: boolean;
    isDark: boolean;
    isPreviewShown: boolean;
    isSoftWrapped: boolean;
    /** Whether the parent last heard that this file has unsaved edits. */
    isKnownDirty: boolean;
}>()({
    tagName: 'vir-files-document',
    events: {
        tabStateChange: defineElementEvent<Partial<FilesTabState>>(),
        /** A breadcrumb asked for this folder-relative folder to be shown in the tree. */
        folderReveal: defineElementEvent<string>(),
        /** Whether the file has unsaved edits, whenever that differs from `isKnownDirty`. */
        dirtyChange: defineElementEvent<boolean>(),
    },
    state() {
        return {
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
            wasShown: false,
            pollHandle: undefined as ReturnType<typeof setInterval> | undefined,
            isSaveRequested: false,
            saveShortcutListener: undefined as AbortController | undefined,
        };
    },
    init({host, updateState}) {
        /**
         * Listens on the Files pane around this element, so the shortcut also saves while focus is
         * on the tree or the tab strip.
         */
        const saveShortcutListener = new AbortController();
        host.getRootNode().addEventListener(
            'keydown',
            (event) => {
                if (
                    host.instanceInputs.isShown &&
                    event instanceof KeyboardEvent &&
                    isSaveShortcut(event)
                ) {
                    event.preventDefault();
                    updateState({
                        isSaveRequested: true,
                    });
                }
            },
            {
                signal: saveShortcutListener.signal,
            },
        );
        updateState({
            saveShortcutListener,
            pollHandle: setInterval(
                async () => {
                    if (
                        !host.instanceInputs.isShown ||
                        document.hidden ||
                        !host.checkVisibility() ||
                        host.instanceState.isSaving ||
                        host.instanceState.pendingFileRead
                    ) {
                        return;
                    }
                    await refreshFile({
                        host,
                        updateState,
                        isForced: false,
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
    cleanup({state, updateState}) {
        clearInterval(state.pollHandle);
        state.saveShortcutListener?.abort();
        /** A remount starts the read again rather than trusting one it may have left. */
        updateState({
            pendingFileRead: undefined,
            pollHandle: undefined,
            saveShortcutListener: undefined,
            wasShown: false,
        });
    },
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            flex-grow: 1;
            min-width: 0;
            min-height: 0;
        }

        :host([hidden]) {
            display: none;
        }

        .document {
            display: flex;
            flex-direction: column;
            flex-grow: 1;
            min-height: 0;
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
        if (!state.file && !state.fileProblem && !state.pendingFileRead) {
            void refreshFile({
                host,
                updateState,
                isForced: true,
            });
        } else if (inputs.isShown && !state.wasShown && !state.isSaving && !state.pendingFileRead) {
            /** Catches up on disk changes made while another tab was shown. */
            void refreshFile({
                host,
                updateState,
                isForced: false,
            });
        }
        if (inputs.isShown !== state.wasShown) {
            updateState({
                wasShown: inputs.isShown,
            });
        }

        const path = inputs.path;
        const file = state.file;
        const isDirty = isEditable(file) && state.editorText !== file.text;
        if (isDirty !== inputs.isKnownDirty) {
            dispatch(
                new events.dirtyChange({
                    detail: isDirty,
                }),
            );
        }
        if (state.isSaveRequested) {
            updateState({
                isSaveRequested: false,
            });
            void save(false);
        }
        const previewKind = previewKindsByExtension[extractExtension(path).extension.toLowerCase()];
        const isPreviewShown = !!previewKind && inputs.isPreviewShown;

        function changeTabState(change: Partial<FilesTabState>) {
            dispatch(
                new events.tabStateChange({
                    detail: change,
                }),
            );
        }

        async function save(isOverwrite: boolean) {
            logDebug('files-save-probe save', {
                isOverwrite,
                isEditable: isEditable(file),
                isSaving: state.isSaving,
                isDirty,
            });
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
                    path,
                    text,
                    knownModifiedAtMs: file.modifiedAtMs,
                    isOverwrite,
                });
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
                    updateState({
                        conflict: await filesClient.call('readFile', {
                            folder,
                            path,
                            knownModifiedAtMs: 0,
                        }),
                    });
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

        function renderToolbar() {
            const hasText = isEditable(file);
            return html`
                <div
                    class="toolbar"
                    ${listen('pointerup', (event) => {
                        const target = event.composedPath()[0];
                        logDebug('files-save-probe toolbar pointerup', {
                            target:
                                target instanceof Element
                                    ? `${target.tagName} ${target.className}`
                                    : target?.constructor.name,
                            x: Math.round(event.clientX),
                            y: Math.round(event.clientY),
                        });
                    })}
                >
                    <span class="breadcrumbs">
                        ${toAncestorPaths(path).map((folderPath) => {
                            return html`
                                <button
                                    type="button"
                                    class="crumb"
                                    ${tooltip(`Show ${folderPath} in the tree`)}
                                    ${listen('click', () => {
                                        dispatch(
                                            new events.folderReveal({
                                                detail: folderPath,
                                            }),
                                        );
                                    })}
                                >
                                    ${splitFilePath(folderPath).name}
                                </button>
                                <span>/</span>
                            `;
                        })}
                        <span class="crumb-file">${splitFilePath(path).name}</span>
                    </span>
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
                                  color: inputs.isSoftWrapped
                                      ? ViraColorVariant.Info
                                      : ViraColorVariant.Plain,
                              })}
                                  ${tooltip(
                                      inputs.isSoftWrapped
                                          ? 'Long lines wrap. Click to scroll them sideways instead.'
                                          : 'Long lines scroll sideways. Click to wrap them.',
                                  )}
                                  ${listen('click', () => {
                                      changeTabState({
                                          isSoftWrapped: !inputs.isSoftWrapped,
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
                                  ${listen('pointerdown', (event) => {
                                      logDebug('files-save-probe pointerdown', {
                                          pointerType: event.pointerType,
                                          isDirty,
                                          isSaving: state.isSaving,
                                      });
                                  })}
                                  ${listen('click', async () => {
                                      logDebug('files-save-probe click', {
                                          isDirty,
                                      });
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
            if (state.fileProblem) {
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
                              isDark: inputs.isDark,
                              isSoftWrapped: inputs.isSoftWrapped,
                          })}
                              ${listen(VirFilesEditor.events.textChange, (event) => {
                                  logDebug('files-save-probe textChange', {
                                      length: event.detail.length,
                                      fileLength: file.text.length,
                                      isSameAsFile: event.detail === file.text,
                                  });
                                  updateState({
                                      editorText: event.detail,
                                  });
                              })}
                          ></${VirFilesEditor}>
                      `
                    : nothing;
            }
        }

        return html`
            <div class="document">${renderToolbar()} ${renderBanners()} ${renderFile()}</div>
        `;
    },
});

/** Puts a file read from disk in the editor, replacing whatever it held. */
function loadIntoEditor({
    host,
    updateState,
    file,
}: Readonly<{
    host: DocumentHost;
    updateState: DocumentUpdateState;
    file: FileContents;
}>) {
    updateState({
        file,
        conflict: undefined,
        fileProblem: undefined,
        editorText: file.text,
        editorDocument: {
            path: host.instanceInputs.path,
            text: file.text,
            revision: (host.instanceState.editorDocument?.revision ?? 0) + 1,
        },
    });
}

/**
 * Reads the file again. An unforced read skips a file whose modification time hasn't moved. Disk
 * changes replace an unedited file, and become a conflict for an edited one unless the disk now
 * holds exactly the edited text.
 */
async function refreshFile({
    host,
    updateState,
    isForced,
}: Readonly<{
    host: DocumentHost;
    updateState: DocumentUpdateState;
    isForced: boolean;
}>) {
    const read = {};
    updateState({
        pendingFileRead: read,
    });
    const isEdited =
        isEditable(host.instanceState.file) &&
        host.instanceState.editorText !== host.instanceState.file.text;
    const known = isEdited
        ? host.instanceState.conflict || host.instanceState.file
        : host.instanceState.file;
    try {
        const result = await filesClient.call('readFile', {
            folder: host.instanceInputs.folder,
            path: host.instanceInputs.path,
            knownModifiedAtMs: isForced || !known ? 0 : known.modifiedAtMs,
        });
        if (host.instanceState.pendingFileRead !== read) {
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
        if (host.instanceState.pendingFileRead === read) {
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
