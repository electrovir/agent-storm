import {ViewerFileStatus, ViewerFileType} from '@agent-storm/common';
import {defineAppElement, type AppContext} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {extractErrorMessage} from '@augment-vir/common';
import {convertDuration} from 'date-vir';
import {css, defineElementEvent, html, listen, nothing, type HtmlInterpolation} from 'element-vir';
import {
    LucideEyeIcon,
    LucideRefreshCwIcon,
    LucideShareIcon,
    tooltip,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraInput,
    ViraSize,
    viraThemeByKeys,
} from 'vira';
import {buildClient} from '../../util/build-client.js';
import {viewerFrameSandboxes} from '../../util/viewer-document.js';
import {loadViewerFile, viewerStatusMessages, type ViewerFile} from '../../util/viewer-load.js';

function renderFrame(file: ViewerFile, fileType: keyof typeof viewerFrameSandboxes) {
    return html`
        <iframe
            class="frame"
            aria-label=${file.resolvedPath}
            sandbox=${viewerFrameSandboxes[fileType]}
            srcdoc=${file.srcdoc}
        ></iframe>
    `;
}

const fileRenderers: Readonly<Record<ViewerFileType, (file: ViewerFile) => HtmlInterpolation>> = {
    [ViewerFileType.Html](file) {
        /** A `srcdoc` frame would resolve the page's relative links against the app's URL. */
        return html`
            <iframe
                class="frame"
                aria-label=${file.resolvedPath}
                sandbox=${viewerFrameSandboxes[ViewerFileType.Html]}
                src=${file.pageUrl}
            ></iframe>
        `;
    },
    [ViewerFileType.Markdown](file) {
        return renderFrame(file, ViewerFileType.Markdown);
    },
    [ViewerFileType.Csv](file) {
        return renderFrame(file, ViewerFileType.Csv);
    },
    [ViewerFileType.Tsv](file) {
        return renderFrame(file, ViewerFileType.Tsv);
    },
    [ViewerFileType.Image](file) {
        return html`
            <div class="image-frame">
                <img src=${file.imageUrl} alt=${file.resolvedPath} />
            </div>
        `;
    },
};

function revokeImage(file: ViewerFile | undefined) {
    if (file?.imageUrl) {
        URL.revokeObjectURL(file.imageUrl);
    }
}

type ViewerTarget = Readonly<{
    folder: string;
    path: string;
}>;

const viewerReadOrder = new WeakMap<
    AbortSignal,
    Readonly<{
        lastStarted: number;
        lastApplied: number;
    }>
>();

/**
 * Shows one file, picked by typing its path. While shown, the file is polled for changes, so a page
 * an AI rewrites updates in place.
 */
export const VirPaneViewer = defineAppElement<
    ViewerTarget & {
        isShown: boolean;
        context: AppContext;
    }
>()({
    tagName: 'vir-pane-viewer',
    events: {
        pathChange: defineElementEvent<string>(),
    },
    state() {
        return {
            /** The folder and path `file` and `problem` belong to. */
            loadedTarget: undefined as ViewerTarget | undefined,
            file: undefined as ViewerFile | undefined,
            problem: undefined as string | undefined,
            draftPath: '',
            pollHandle: undefined as ReturnType<typeof setInterval> | undefined,
            lifecycle: new AbortController(),
        };
    },
    init({updateState, host}) {
        updateState({
            pollHandle: setInterval(
                async () => {
                    if (
                        !host.instanceInputs.isShown ||
                        !host.instanceInputs.path ||
                        document.hidden ||
                        !host.checkVisibility()
                    ) {
                        return;
                    }
                    await refresh({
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
    cleanup({state}) {
        state.lifecycle.abort();
        clearInterval(state.pollHandle);
        revokeImage(state.file);
    },
    styles: css`
        :host {
            display: contents;
        }

        .viewer {
            position: absolute;
            inset: 0;
            display: flex;
            flex-direction: column;
            overflow: hidden;
        }

        .toolbar {
            display: flex;
            align-items: center;
            gap: 8px;
            padding: 6px 8px;
            border-bottom: 1px solid
                ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};

            & .path {
                flex-grow: 1;
                min-width: 0;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
                font-size: 12px;
                color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
            }
        }

        .frame {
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

        .message,
        .empty {
            display: flex;
            flex-direction: column;
            align-items: center;
            justify-content: center;
            flex-grow: 1;
            gap: 12px;
            padding: 16px;
            font-size: 13px;
            text-align: center;
        }

        .empty .picker {
            display: flex;
            gap: 8px;
            width: 100%;
            max-width: 480px;

            & ${ViraInput} {
                flex-grow: 1;
                min-width: 0;
            }
        }
    `,
    render({inputs, state, updateState, dispatch, events, host}) {
        if (
            !state.loadedTarget ||
            inputs.folder !== state.loadedTarget.folder ||
            inputs.path !== state.loadedTarget.path
        ) {
            state.lifecycle.abort();
            revokeImage(state.file);
            updateState({
                loadedTarget: {
                    folder: inputs.folder,
                    path: inputs.path,
                },
                file: undefined,
                problem: undefined,
                lifecycle: new AbortController(),
            });
            if (inputs.path) {
                void refresh({
                    host,
                    updateState,
                    isForced: true,
                });
            }
        }

        function openDraftPath() {
            const path = state.draftPath.trim();
            if (path) {
                dispatch(
                    new events.pathChange({
                        detail: path,
                    }),
                );
            }
        }

        if (!inputs.path) {
            return html`
                <div class="viewer">
                    <div class="empty">
                        <span>
                            Enter the path of an HTML, Markdown, CSV, TSV, or image file. A relative
                            path is relative to this folder.
                        </span>
                        <div class="picker">
                            <${ViraInput.assign({
                                value: state.draftPath,
                                placeholder: 'notes.md',
                            })}
                                ${listen(ViraInput.events.valueChange, (event) => {
                                    updateState({
                                        draftPath: event.detail,
                                    });
                                })}
                                ${listen('keydown', (event) => {
                                    if (
                                        check.instanceOf(event, KeyboardEvent) &&
                                        event.key === 'Enter'
                                    ) {
                                        openDraftPath();
                                    }
                                })}
                            ></${ViraInput}>
                            <${ViraButton.assign({
                                text: 'Open',
                                buttonSize: ViraSize.Small,
                                isDisabled: !state.draftPath.trim(),
                            })}
                                ${listen('click', () => {
                                    openDraftPath();
                                })}
                            ></${ViraButton}>
                        </div>
                    </div>
                </div>
            `;
        }

        /** Firefox on desktop has no `canShare`, and other browsers only share some file types. */
        const shareFile =
            state.file &&
            'canShare' in navigator &&
            navigator.canShare({
                files: [
                    state.file.shareFile,
                ],
            })
                ? state.file.shareFile
                : undefined;
        const fileManagerName =
            inputs.context.folderData.value.live?.listing.fileManagerName || 'file manager';

        return html`
            <div class="viewer">
                <div class="toolbar">
                    <span class="path">${state.file?.resolvedPath || inputs.path}</span>
                    <${ViraButton.assign({
                        icon: LucideShareIcon,
                        buttonSize: ViraSize.Small,
                        buttonEmphasis: ViraEmphasis.Subtle,
                        color: ViraColorVariant.Neutral,
                        isDisabled: !shareFile,
                    })}
                        ${tooltip(shareFile ? 'Share file' : "This browser can't share this file")}
                        aria-label="Share file"
                        ${listen('click', async () => {
                            if (!shareFile) {
                                return;
                            }
                            try {
                                await navigator.share({
                                    files: [
                                        shareFile,
                                    ],
                                });
                            } catch (error) {
                                /** Closing the share sheet without picking a target rejects. */
                                if (
                                    !(error instanceof DOMException && error.name === 'AbortError')
                                ) {
                                    throw error;
                                }
                            }
                        })}
                    ></${ViraButton}>
                    <${ViraButton.assign({
                        icon: LucideEyeIcon,
                        buttonSize: ViraSize.Small,
                        buttonEmphasis: ViraEmphasis.Subtle,
                        color: ViraColorVariant.Neutral,
                    })}
                        ${tooltip(`Reveal in ${fileManagerName}`)}
                        aria-label=${`Reveal in ${fileManagerName}`}
                        ${listen('click', async () => {
                            await buildClient.call('revealViewerFile', {
                                folder: inputs.folder,
                                path: inputs.path,
                            });
                        })}
                    ></${ViraButton}>
                    <${ViraButton.assign({
                        icon: LucideRefreshCwIcon,
                        buttonSize: ViraSize.Small,
                        buttonEmphasis: ViraEmphasis.Subtle,
                        color: ViraColorVariant.Neutral,
                    })}
                        ${tooltip('Reload')}
                        aria-label="Reload"
                        ${listen('click', async () => {
                            await refresh({
                                host,
                                updateState,
                                isForced: true,
                            });
                        })}
                    ></${ViraButton}>
                    <${ViraButton.assign({
                        text: 'Change',
                        buttonSize: ViraSize.Small,
                    })}
                        ${listen('click', () => {
                            updateState({
                                draftPath: inputs.path,
                            });
                            dispatch(
                                new events.pathChange({
                                    detail: '',
                                }),
                            );
                        })}
                    ></${ViraButton}>
                </div>
                ${state.problem
                    ? html`
                          <div class="message">${state.problem}</div>
                      `
                    : state.file
                      ? fileRenderers[state.file.fileType](state.file)
                      : nothing}
            </div>
        `;
    },
});

/**
 * Loads the tab's current file into the element's state. A forced load skips the unchanged check.
 * An answer for a path the tab has since left is dropped.
 */
async function refresh({
    host,
    updateState,
    isForced,
}: Readonly<{
    host: InstanceType<typeof VirPaneViewer>;
    updateState: (newState: Partial<InstanceType<typeof VirPaneViewer>['instanceState']>) => void;
    isForced: boolean;
}>) {
    const {folder, path} = host.instanceInputs;
    const signal = host.instanceState.lifecycle.signal;
    const previousReadOrder = viewerReadOrder.get(signal);
    const readNumber = (previousReadOrder?.lastStarted ?? 0) + 1;
    viewerReadOrder.set(signal, {
        lastStarted: readNumber,
        lastApplied: previousReadOrder?.lastApplied ?? 0,
    });
    const knownFile = host.instanceState.file;
    const result = await loadViewerFile({
        folder,
        path,
        knownModifiedAtMs: isForced || !knownFile ? 0 : knownFile.modifiedAtMs,
    }).catch((error: unknown) => {
        return extractErrorMessage(error);
    });

    const currentReadOrder = viewerReadOrder.get(signal);
    if (
        signal.aborted ||
        host.instanceInputs.folder !== folder ||
        host.instanceInputs.path !== path ||
        !currentReadOrder ||
        readNumber < currentReadOrder.lastApplied
    ) {
        if (!check.isString(result)) {
            revokeImage(result.file);
        }
        return;
    }
    viewerReadOrder.set(signal, {
        ...currentReadOrder,
        lastApplied: readNumber,
    });
    if (check.isString(result)) {
        updateState({
            problem: result,
        });
    } else if (result.status !== ViewerFileStatus.Unchanged) {
        revokeImage(host.instanceState.file);
        updateState({
            file: result.file,
            problem: viewerStatusMessages[result.status],
        });
    } else if (host.instanceState.problem != undefined) {
        updateState({
            problem: undefined,
        });
    }
}
