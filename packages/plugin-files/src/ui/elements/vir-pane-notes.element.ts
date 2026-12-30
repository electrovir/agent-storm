import {defineAppElement, isDarkMode, listenToDarkMode} from '@agent-storm/core/frontend';
import {convertDuration} from 'date-vir';
import {css, html, listen} from 'element-vir';
import {VirFilesEditor} from './vir-files-editor.element.js';

/** The editor picks its grammar from the path's extension, so `.txt` keeps notes plain text. */
const notesPath = 'notes.txt';

/** A plain text editor whose text belongs to its tab rather than to a file. */
export const VirPaneNotes = defineAppElement<{
    text: string;
    /**
     * Called once typing pauses rather than on every keystroke. An input rather than an event:
     * element-vir's `listen` drops events once the tab's DOM is torn down, which is when cleanup
     * saves the last edits.
     */
    saveText: (text: string) => void;
}>()({
    tagName: 'vir-pane-notes',
    state({inputs}) {
        return {
            /** Its `text` follows every edit, so a remount rebuilds the editor with the latest. */
            document: {
                path: notesPath,
                text: inputs.text,
                revision: 0,
            },
            /**
             * The last `text` input. Only a change to it replaces the editor's text, not a render
             * that runs before this window's own save has reached the input.
             */
            seenText: inputs.text,
            pendingSave: undefined as ReturnType<typeof setTimeout> | undefined,
            isDark: isDarkMode(),
            stopThemeListener: undefined as (() => void) | undefined,
        };
    },
    init({updateState}) {
        updateState({
            stopThemeListener: listenToDarkMode((isDark) => {
                updateState({
                    isDark,
                });
            }),
        });
    },
    cleanup({inputs, state, updateState}) {
        state.stopThemeListener?.();
        if (state.pendingSave) {
            clearTimeout(state.pendingSave);
            inputs.saveText(state.document.text);
        }
        updateState({
            pendingSave: undefined,
            stopThemeListener: undefined,
        });
    },
    styles: css`
        :host {
            display: contents;
        }

        ${VirFilesEditor} {
            position: absolute;
            inset: 0;
        }
    `,
    render({inputs, state, updateState, host}) {
        if (inputs.text !== state.seenText) {
            updateState({
                seenText: inputs.text,
            });
            /** Another window's edit loses to one of this window's that is waiting to save. */
            if (!state.pendingSave && inputs.text !== state.document.text) {
                updateState({
                    document: {
                        path: notesPath,
                        text: inputs.text,
                        revision: state.document.revision + 1,
                    },
                });
            }
        }

        return html`
            <${VirFilesEditor.assign({
                document: state.document,
                isDark: state.isDark,
                isSoftWrapped: true,
            })}
                ${listen(VirFilesEditor.events.textChange, (event) => {
                    clearTimeout(host.instanceState.pendingSave);
                    updateState({
                        document: {
                            ...host.instanceState.document,
                            text: event.detail,
                        },
                        /** Every save writes the whole tab layout to the server. */
                        pendingSave: setTimeout(
                            () => {
                                updateState({
                                    pendingSave: undefined,
                                });
                                host.instanceInputs.saveText(host.instanceState.document.text);
                            },
                            convertDuration(
                                {
                                    milliseconds: 500,
                                },
                                {
                                    milliseconds: true,
                                },
                            ).milliseconds,
                        ),
                    });
                })}
            ></${VirFilesEditor}>
        `;
    },
});
