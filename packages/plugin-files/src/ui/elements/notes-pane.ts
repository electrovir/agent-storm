import {
    PaneMounting,
    updateTabState,
    type PaneDefinition,
    type PaneRenderParams,
} from '@agent-storm/core/frontend';
import {html} from 'element-vir';
import {defineShape} from 'object-shape-tester';
import {createSizedIcon, LucideNotebookPenIcon} from 'vira';
import {VirPaneNotes} from './vir-pane-notes.element.js';

/** A Notes tab's own state, saved with the tab layout and never to a file. */
const notesTabStateShape = defineShape({
    text: '',
});

function renderNotes(params: PaneRenderParams<typeof notesTabStateShape>) {
    return html`
        <${VirPaneNotes.assign({
            text: params.tabState.text,
            saveText(text) {
                params.writeLayout((current) => {
                    return updateTabState(current, {
                        tabId: params.tabId,
                        state: {
                            text,
                        } satisfies typeof notesTabStateShape.runtimeType,
                    });
                });
            },
        })}></${VirPaneNotes}>
    `;
}

/** A tab of plain text notes that only that tab keeps. Closing the tab throws them away. */
export const notesPane: PaneDefinition<typeof notesTabStateShape> = {
    id: 'notes',
    tabStateShape: notesTabStateShape,
    label() {
        return 'Notes';
    },
    newTabEntries() {
        return [
            {
                label: 'Notes',
                state: undefined,
            },
        ];
    },
    icon: createSizedIcon(LucideNotebookPenIcon, 14),
    /** Stays mounted once shown so the editor's undo history survives switching tabs. */
    mounting: PaneMounting.OnceDisplayed,
    isAvailable() {
        return true;
    },
    render: renderNotes,
};
