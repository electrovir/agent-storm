import {defineSettingsSection, SettingsSection} from '@agent-storm/core/frontend';
import {html} from 'element-vir';
import {botsPluginId} from '../../bots-api.js';
import {findBotsState} from '../../util/bots-state.js';
import {VirBotsInstall} from './vir-bots-install.element.js';

/** Each repo whose config may list bots, including dismissed bots. */
export const botsFoldersSettingsSection = defineSettingsSection({
    pluginId: botsPluginId,
    name: 'folders',
    label: 'Bot installations',
    coreSection: SettingsSection.Bots,
    searchTerms: [
        'enable',
        'install',
        'folder',
        'repo',
    ],
    render({context}) {
        return html`
            <span class="card-title">Bot installations</span>
            ${findBotsState(context).snapshot.value.state?.repos.map((repo) => {
                return html`
                    <${VirBotsInstall.assign({
                        repo,
                        isListingInstalledBots: true,
                    })}></${VirBotsInstall}>
                `;
            })}
        `;
    },
});
