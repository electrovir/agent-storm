// cspell:words keymap

import {defineAppElement, logDebug} from '@agent-storm/core/frontend';
import {editorSurfaceTheme} from '@agent-storm/plugin-diff/src/ui/elements/diff-editor-colors.js';
import {loadSyntaxExtensionsForAsyncProp} from '@agent-storm/plugin-diff/src/util/diff-syntax.js';
import {defaultKeymap, history, historyKeymap, indentWithTab} from '@codemirror/commands';
import {bracketMatching, foldGutter, foldKeymap, indentOnInput} from '@codemirror/language';
import {highlightSelectionMatches, search, searchKeymap} from '@codemirror/search';
import {Compartment, EditorState, Transaction} from '@codemirror/state';
import {
    drawSelection,
    EditorView,
    highlightActiveLine,
    highlightActiveLineGutter,
    highlightSpecialChars,
    keymap,
    lineNumbers,
} from '@codemirror/view';
import {asyncProp, css, defineElementEvent, html, listen, onDomCreated} from 'element-vir';

/**
 * The text the editor should show. A new `path` mounts a fresh editor, and a new `revision`
 * replaces the text in the current one.
 */
export type EditorDocument = Readonly<{
    path: string;
    text: string;
    revision: number;
}>;

function themeExtension(isDark: boolean) {
    return EditorView.theme(editorSurfaceTheme(isDark), {
        dark: isDark,
    });
}

/**
 * CodeMirror joins lines with `\n` unless told otherwise, so a Windows file would save with every
 * line ending rewritten. Only a file with no bare `\n` is kept on `\r\n`: given a separator,
 * CodeMirror splits on nothing else, and a bare `\n` would then sit inside a line.
 */
function lineSeparatorExtension(text: string) {
    return text.includes('\r\n') && !/(?<!\r)\n/.test(text)
        ? [
              EditorState.lineSeparator.of('\r\n'),
          ]
        : [];
}

/**
 * How many indexes, counting up from 0, pass `isMatch` before the first that fails. A loop rather
 * than an array method: it runs over every character of a file that can be megabytes long.
 */
function countMatching({
    length,
    isMatch,
}: Readonly<{length: number; isMatch: (index: number) => boolean}>) {
    for (let index = 0; index < length; index++) {
        if (!isMatch(index)) {
            return index;
        }
    }
    return length;
}

/** The smallest single replacement that turns `before` into `after`. */
function toMinimalChange({before, after}: Readonly<{before: string; after: string}>) {
    const prefixLength = countMatching({
        length: Math.min(before.length, after.length),
        isMatch(index) {
            return before[index] === after[index];
        },
    });
    const suffixLength = countMatching({
        length: Math.min(before.length, after.length) - prefixLength,
        isMatch(offset) {
            return before[before.length - 1 - offset] === after[after.length - 1 - offset];
        },
    });
    return {
        from: prefixLength,
        to: before.length - suffixLength,
        insert: after.slice(prefixLength, after.length - suffixLength),
    };
}

/** An editable CodeMirror editor for one file at a time. */
export const VirFilesEditor = defineAppElement<{
    document: EditorDocument;
    isDark: boolean;
    isSoftWrapped: boolean;
}>()({
    tagName: 'vir-files-editor',
    events: {
        /** The user changed the text. */
        textChange: defineElementEvent<string>(),
    },
    state() {
        return {
            /** Captured with `onDomCreated` because CodeMirror builds its own DOM. */
            editorParent: undefined as HTMLElement | undefined,
            view: undefined as EditorView | undefined,
            /** The document the editor last loaded, to tell a new revision from a re-render. */
            shown: undefined as EditorDocument | undefined,
            shownIsDark: false,
            shownIsSoftWrapped: false,
            themeCompartment: new Compartment(),
            wrapCompartment: new Compartment(),
            /**
             * Grammar for the open path. The editor waits for it instead of mounting plain and
             * mounting again when it lands, which would lose the cursor and scroll position.
             */
            syntax: asyncProp({
                equalityCheck: Object.is,
                updateCallback: loadSyntaxExtensionsForAsyncProp,
            }),
        };
    },
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            min-width: 0;
            min-height: 0;
        }

        .editor-host {
            flex-grow: 1;
            min-width: 0;
            min-height: 0;
            overflow: hidden;
        }
    `,
    cleanup({state, updateState}) {
        state.view?.destroy();
        /** A remount, such as the tab moving to another group, builds a new view. */
        updateState({
            view: undefined,
            shown: undefined,
        });
    },
    render({inputs, state, updateState, host, dispatch, events}) {
        state.syntax.update(inputs.document.path);

        if (state.editorParent && state.syntax.isResolved()) {
            const view = state.view;
            if (view && state.shown?.path === inputs.document.path) {
                if (state.shown.revision !== inputs.document.revision) {
                    /**
                     * Replacing only the changed span, rather than the whole document, keeps the
                     * cursor and scroll position where they were when a file reloads from disk.
                     */
                    view.dispatch({
                        changes: toMinimalChange({
                            before: view.state.doc.toString(),
                            after: inputs.document.text,
                        }),
                        /** Marks the change as the disk's, so it isn't reported as the user's edit. */
                        annotations: Transaction.remote.of(true),
                    });
                    updateState({
                        shown: inputs.document,
                    });
                }
                if (
                    state.shownIsDark !== inputs.isDark ||
                    state.shownIsSoftWrapped !== inputs.isSoftWrapped
                ) {
                    view.dispatch({
                        effects: [
                            state.themeCompartment.reconfigure(themeExtension(inputs.isDark)),
                            state.wrapCompartment.reconfigure(
                                inputs.isSoftWrapped ? EditorView.lineWrapping : [],
                            ),
                        ],
                    });
                    updateState({
                        shownIsDark: inputs.isDark,
                        shownIsSoftWrapped: inputs.isSoftWrapped,
                    });
                }
            } else {
                view?.destroy();
                updateState({
                    view: new EditorView({
                        parent: state.editorParent,
                        root: host.shadowRoot,
                        doc: inputs.document.text,
                        extensions: [
                            lineNumbers(),
                            highlightActiveLineGutter(),
                            highlightActiveLine(),
                            highlightSpecialChars(),
                            drawSelection(),
                            foldGutter(),
                            bracketMatching(),
                            highlightSelectionMatches(),
                            search({
                                top: true,
                            }),
                            indentOnInput(),
                            history(),
                            keymap.of([
                                indentWithTab,
                                ...defaultKeymap,
                                ...historyKeymap,
                                ...foldKeymap,
                                ...searchKeymap,
                            ]),
                            lineSeparatorExtension(inputs.document.text),
                            state.themeCompartment.of(themeExtension(inputs.isDark)),
                            state.wrapCompartment.of(
                                inputs.isSoftWrapped ? EditorView.lineWrapping : [],
                            ),
                            state.syntax.value,
                            EditorView.updateListener.of((update) => {
                                if (update.docChanged) {
                                    logDebug('files-save-probe docChanged', {
                                        userEvents: update.transactions.map((transaction) => {
                                            return transaction.annotation(Transaction.userEvent);
                                        }),
                                        isRemote: update.transactions.map((transaction) => {
                                            return !!transaction.annotation(Transaction.remote);
                                        }),
                                    });
                                }
                                if (
                                    update.docChanged &&
                                    update.transactions.some((transaction) => {
                                        return !transaction.annotation(Transaction.remote);
                                    })
                                ) {
                                    dispatch(
                                        new events.textChange({
                                            detail: update.state.doc.toString(),
                                        }),
                                    );
                                }
                            }),
                        ],
                    }),
                    shown: inputs.document,
                    shownIsDark: inputs.isDark,
                    shownIsSoftWrapped: inputs.isSoftWrapped,
                });
            }
        }

        return html`
            <div
                class="editor-host"
                ${listen('beforeinput', (event) => {
                    logDebug('files-save-probe beforeinput', {
                        inputType: event.inputType,
                        dataLength: event.data?.length,
                    });
                })}
                ${onDomCreated((element) => {
                    if (element instanceof HTMLElement && !state.editorParent) {
                        updateState({
                            editorParent: element,
                        });
                    }
                })}
            ></div>
        `;
    },
});
