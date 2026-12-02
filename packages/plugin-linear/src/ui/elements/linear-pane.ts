import {PaneMounting, updateTabState, type PaneDefinition} from '@agent-storm/core/frontend';
import {html, listen} from 'element-vir';
import {createSizedIcon, LucideTicketIcon} from 'vira';
import {linearPluginId} from '../../linear-api.js';
import {linearTabStateShape} from '../../util/linear-memory.js';
import {VirLinearPane} from './vir-linear-pane.element.js';

/** A tab with the folder's Linear ticket, and a search to open any other. */
export const linearPane: PaneDefinition<typeof linearTabStateShape> = {
    id: linearPluginId,
    tabStateShape: linearTabStateShape,
    label({tabState}) {
        return tabState.history[tabState.historyIndex] || 'Linear';
    },
    newTabEntries() {
        return [
            {
                label: 'Linear',
                state: undefined,
            },
        ];
    },
    icon: createSizedIcon(LucideTicketIcon, 14),
    /** Stays mounted once shown so the search and its results survive switching tabs. */
    mounting: PaneMounting.OnceDisplayed,
    isAvailable() {
        return true;
    },
    render(params) {
        return html`
            <${VirLinearPane.assign({
                context: params.context,
                folder: params.folder,
                tabState: params.tabState,
            })}
                ${listen(VirLinearPane.events.tabStateChange, (event) => {
                    params.writeLayout((current) => {
                        return updateTabState(current, {
                            tabId: params.tabId,
                            state: event.detail,
                        });
                    });
                })}
            ></${VirLinearPane}>
        `;
    },
};
