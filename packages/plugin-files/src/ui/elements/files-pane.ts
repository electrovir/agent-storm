import {
    PaneMounting,
    updateTabState,
    type PaneDefinition,
    type PaneRenderParams,
} from '@agent-storm/core/frontend';
import {basename} from '@agent-storm/plugin-diff/src/ui/elements/diff-file-row.js';
import {html, listen} from 'element-vir';
import {createSizedIcon, LucideFolderTreeIcon} from 'vira';
import {filesPaneId} from '../../files-api.js';
import {filesTabStateShape} from '../../util/files-memory.js';
import {confirmDiscard, unsavedPathsByTabId} from '../../util/unsaved-tabs.js';
import {VirPaneFiles} from './vir-pane-files.element.js';

function renderFiles(params: PaneRenderParams<typeof filesTabStateShape>) {
    return html`
        <${VirPaneFiles.assign({
            folder: params.folder,
            tabId: params.tabId,
            tabState: params.tabState,
            isShown: params.isDisplayed && params.isActive,
            isMobile: params.isMobile,
        })}
            ${listen(VirPaneFiles.events.tabStateChange, (event) => {
                params.writeLayout((current) => {
                    return updateTabState(current, {
                        tabId: params.tabId,
                        state: event.detail,
                    });
                });
            })}
        ></${VirPaneFiles}>
    `;
}

/** A tab with the folder's file tree beside an editor for the file picked in it. */
export const filesPane: PaneDefinition<typeof filesTabStateShape> = {
    id: filesPaneId,
    tabStateShape: filesTabStateShape,
    label({tabState}) {
        return tabState.openPath ? basename(tabState.openPath) : 'Files';
    },
    newTabEntries() {
        return [
            {
                label: 'Files',
                state: undefined,
            },
        ];
    },
    icon: createSizedIcon(LucideFolderTreeIcon, 14),
    /** Stays mounted once shown so unsaved edits and the editor's undo history survive. */
    mounting: PaneMounting.OnceDisplayed,
    isAvailable() {
        return true;
    },
    render: renderFiles,
    confirmClose({tabId}) {
        const unsavedPath = unsavedPathsByTabId.get(tabId);
        return !unsavedPath || confirmDiscard(unsavedPath);
    },
};
