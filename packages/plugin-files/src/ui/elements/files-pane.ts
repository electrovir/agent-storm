import {filesPaneId, filesTabStateShape} from '@agent-storm/common';
import {
    PaneMounting,
    updateTabState,
    type PaneDefinition,
    type PaneRenderParams,
} from '@agent-storm/core/frontend';
import {html, listen} from 'element-vir';
import {createSizedIcon, LucideFolderTreeIcon} from 'vira';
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

/** A tab with the folder's file tree beside tabs of editors for the files picked in it. */
export const filesPane: PaneDefinition<typeof filesTabStateShape> = {
    id: filesPaneId,
    tabStateShape: filesTabStateShape,
    label() {
        return 'Files';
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
        const unsavedPaths = unsavedPathsByTabId.get(tabId);
        return !unsavedPaths || confirmDiscard(unsavedPaths);
    },
};
