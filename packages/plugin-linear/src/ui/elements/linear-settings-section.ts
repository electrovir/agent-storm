import {defineSettingsSection, SettingsGroup} from '@agent-storm/core/frontend';
import {html} from 'element-vir';
import {LucideCircleSlashIcon} from 'vira';
import {linearPluginId} from '../../linear-api.js';
import {findLinearState} from '../../util/linear-state.js';
import {VirLinearSettings} from './vir-linear-settings.element.js';

/** The Linear API keys, per-workspace default folders, and priority views. */
export const linearSettingsSection = defineSettingsSection({
    pluginId: linearPluginId,
    name: 'settings',
    navigation: {
        group: SettingsGroup.Connections,
        icon: LucideCircleSlashIcon,
    },
    label: 'Linear',
    searchTerms: [
        'api key',
        'ticket',
        'issue',
        'priority',
        'views',
        'workspace',
        'organization',
        'folder',
    ],
    render({context}) {
        const linearState = findLinearState(context);
        return linearState
            ? html`
                  <${VirLinearSettings.assign({
                      context,
                      linearState,
                  })}></${VirLinearSettings}>
              `
            : 'Turn on the Linear tab to connect Linear.';
    },
});
