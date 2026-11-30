import {
    createSettingsTarget,
    defineSettingsSection,
    SettingsSection,
} from '@agent-storm/core/frontend';
import {html, listen} from 'element-vir';
import {botsPluginId} from '../../bots-api.js';
import {VirBotsSettings} from './vir-bots-settings.element.js';

/** Each bot's schedule, permissions, limits, and environment variables. */
export const botsSettingsSection = defineSettingsSection<
    Readonly<{
        botId: string;
    }>
>({
    pluginId: botsPluginId,
    name: 'bots',
    label: 'Bots',
    coreSection: SettingsSection.Bots,
    searchTerms: [
        'interval',
        'limit',
        'spend',
        'environment',
        'variable',
    ],
    schemaCardTitle: undefined,
    schemaKeys: [],
    render({context, details}) {
        return html`
            <${VirBotsSettings.assign({
                botId: details?.botId,
            })}
                ${listen(VirBotsSettings.events.botSelect, (event) => {
                    context.openSettings(
                        createSettingsTarget({
                            section: botsSettingsSection,
                            details: {
                                botId: event.detail,
                            },
                        }),
                    );
                })}
            ></${VirBotsSettings}>
        `;
    },
});
