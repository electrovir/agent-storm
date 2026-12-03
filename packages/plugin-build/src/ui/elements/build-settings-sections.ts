import {
    createSettingsTarget,
    defineSettingsSection,
    SettingsSection,
} from '@agent-storm/core/frontend';
import {getObjectTypedKeys} from '@augment-vir/common';
import {html, listen, nothing} from 'element-vir';
import {buildPluginId} from '../../build-api.js';
import {pluginThreadModelLabels} from '../../util/model-default-settings.js';
import {VirAiChatAuthDefaults} from './vir-ai-chat-auth-defaults.element.js';
import {VirAiChatAuthMethods} from './vir-ai-chat-auth-methods.element.js';
import {VirAiChatModelDefaults} from './vir-ai-chat-model-defaults.element.js';

const searchTerms = [
    'model',
    'effort',
    'default',
];

const runtimeModeSearchTerms = [
    'runtime mode',
    'permissions',
    'full access',
    'auto',
];

const authSearchTerms = [
    'auth',
    'login',
    'api key',
    'token',
];

/**
 * The model, effort, and runtime mode every new AI chat starts with, unless its folder has its own,
 * and the saved auth methods.
 */
export const aiChatSettingsSection = defineSettingsSection({
    pluginId: buildPluginId,
    name: 'ai-chat',
    label: 'AI Chat',
    searchTerms: [
        ...searchTerms,
        ...runtimeModeSearchTerms,
        ...authSearchTerms,
    ],
    isPerAccount: true,
    schemaCardTitle: undefined,
    schemaKeys: [],
    render({context, settings, changeSettings}) {
        return html`
            <${VirAiChatModelDefaults.assign({
                context,
                settings,
                folderPicker: undefined,
                origin: undefined,
            })}
                ${listen(VirAiChatModelDefaults.events.settingsChange, (event) => {
                    changeSettings(event.detail);
                })}
            ></${VirAiChatModelDefaults}>
            <${VirAiChatAuthMethods}></${VirAiChatAuthMethods}>
        `;
    },
});

/** Each folder's own model, effort, runtime mode, and auth for new AI chats. */
export const folderSettingsSection = defineSettingsSection<
    Readonly<{
        folder: string;
    }>
>({
    pluginId: buildPluginId,
    name: 'folders',
    label: 'Folders',
    searchTerms: [
        ...searchTerms,
        ...runtimeModeSearchTerms,
        ...authSearchTerms,
        'folder',
    ],
    schemaCardTitle: undefined,
    schemaKeys: [],
    render({context, settings, details, changeSettings}) {
        return html`
            <${VirAiChatModelDefaults.assign({
                context,
                settings,
                folderPicker: {
                    folder: details?.folder,
                },
                origin: undefined,
            })}
                ${listen(VirAiChatModelDefaults.events.settingsChange, (event) => {
                    changeSettings(event.detail);
                })}
                ${listen(VirAiChatModelDefaults.events.folderSelect, (event) => {
                    context.openSettings(
                        createSettingsTarget({
                            section: folderSettingsSection,
                            details: {
                                folder: event.detail,
                            },
                        }),
                    );
                })}
            ></${VirAiChatModelDefaults}>
            ${details?.folder
                ? html`
                      <${VirAiChatAuthDefaults.assign({
                          settings,
                          folder: details.folder,
                      })}
                          ${listen(VirAiChatAuthDefaults.events.settingsChange, (event) => {
                              changeSettings(event.detail);
                          })}
                      ></${VirAiChatAuthDefaults}>
                  `
                : nothing}
        `;
    },
});

/** What each provider logs in with by default, beside the other folder defaults. */
export const authDefaultsSettingsSection = defineSettingsSection({
    pluginId: buildPluginId,
    name: 'auth-defaults',
    label: 'Default auth',
    coreSection: SettingsSection.Folders,
    searchTerms: [
        ...authSearchTerms,
        'default',
    ],
    isPerAccount: true,
    schemaCardTitle: undefined,
    schemaKeys: [],
    render({settings, changeSettings}) {
        return html`
            <${VirAiChatAuthDefaults.assign({
                settings,
                folder: undefined,
            })}
                ${listen(VirAiChatAuthDefaults.events.settingsChange, (event) => {
                    changeSettings(event.detail);
                })}
            ></${VirAiChatAuthDefaults}>
        `;
    },
});

/** How the message box finds what `@` lists, which render as plain rows. */
export const messageBoxSettingsSection = defineSettingsSection({
    pluginId: buildPluginId,
    name: 'message-box',
    label: 'Message box',
    coreSection: SettingsSection.Ai,
    searchTerms: [
        'file',
        'path',
    ],
    schemaCardTitle: 'Message box',
    schemaKeys: [
        'composerPathRoot',
    ],
});

/** The models manual reviews and watch mode run on, which override the AI chat defaults. */
export const reviewModelSettingsSection = defineSettingsSection({
    pluginId: buildPluginId,
    name: 'review-models',
    label: 'Background models',
    coreSection: SettingsSection.Ai,
    searchTerms: [
        ...searchTerms,
        'review',
        'manual review',
        'watch mode',
    ],
    isPerAccount: true,
    schemaCardTitle: undefined,
    schemaKeys: [],
    render({context, settings, changeSettings}) {
        return getObjectTypedKeys(pluginThreadModelLabels).map((origin) => {
            return html`
                <${VirAiChatModelDefaults.assign({
                    context,
                    settings,
                    folderPicker: undefined,
                    origin,
                })}
                    ${listen(VirAiChatModelDefaults.events.settingsChange, (event) => {
                        changeSettings(event.detail);
                    })}
                ></${VirAiChatModelDefaults}>
            `;
        });
    },
});
