import {defineSettingsSection, SettingsSection} from '@agent-storm/core/frontend';
import {html} from 'element-vir';
import {botsPluginId} from '../../bots-api.js';
import {findBotsState} from '../../util/bots-state.js';
import {VirBotsFolders} from './vir-bots-folders.element.js';

/** Each repo whose config may list bots, whether Allow Bots is on for it, and its bots. */
export const botsFoldersSettingsSection = defineSettingsSection({
    pluginId: botsPluginId,
    name: 'folders',
    label: 'Allowed folders',
    coreSection: SettingsSection.Bots,
    searchTerms: [
        'enable',
        'approve',
        'folder',
        'repo',
    ],
    render({context}) {
        return html`
            <span class="card-title">Allowed folders</span>
            <${VirBotsFolders.assign({
                snapshot: findBotsState(context).snapshot.value,
            })}></${VirBotsFolders}>
        `;
    },
});
