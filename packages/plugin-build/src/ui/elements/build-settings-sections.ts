import {
    defineSettingsSection,
    isAdminLoggedIn,
    SettingsGroup,
    SettingsSection,
} from '@agent-storm/core/frontend';
import {getObjectTypedKeys} from '@augment-vir/common';
import {html, listen, nothing} from 'element-vir';
import {
    LucideArrowRightIcon,
    LucideKeyRoundIcon,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraSize,
} from 'vira';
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

const authSearchTerms = [
    'auth',
    'login',
    'credentials',
    'sign in',
    'api key',
    'token',
];

/** The model and effort every new AI chat starts with, unless its folder has its own. */
export const aiChatSettingsSection = defineSettingsSection({
    pluginId: buildPluginId,
    name: 'ai-chat',
    label: 'New chats',
    coreSection: SettingsSection.Ai,
    searchTerms,
    isPerAccount: true,
    render({context, settings, changeSettings}) {
        return html`
            <span class="card-title">
                New chats
                <small>Just you</small>
            </span>
            <${VirAiChatModelDefaults.assign({
                settings,
                folder: undefined,
                origin: undefined,
            })}
                ${listen(VirAiChatModelDefaults.events.settingsChange, (event) => {
                    changeSettings(event.detail);
                })}
            ></${VirAiChatModelDefaults}>
            ${isAdminLoggedIn()
                ? html`
                      <${ViraButton.assign({
                          text: 'Folder overrides',
                          color: ViraColorVariant.Info,
                          icon: LucideArrowRightIcon,
                          buttonSize: ViraSize.Small,
                          buttonEmphasis: ViraEmphasis.Subtle,
                      })}
                          ${listen('click', () => {
                              context.openSettings({
                                  section: SettingsSection.Folders,
                              });
                          })}
                      ></${ViraButton}>
                  `
                : nothing}
        `;
    },
});

/** Each repo's own model, effort, and auth for new AI chats, shared by its worktrees. */
export const folderSettingsSection = defineSettingsSection({
    pluginId: buildPluginId,
    name: 'folders',
    label: 'AI chat overrides',
    coreSection: SettingsSection.Folders,
    searchTerms: [
        ...searchTerms,
        ...authSearchTerms,
        'folder',
    ],
    render({context, settings, folder, changeSettings}) {
        if (!folder) {
            return html`
                <span class="muted">
                    Choose a folder to override its model and sign-in methods.
                </span>
            `;
        }
        const repo = context.folderData.value.folderInfo.get(folder)?.parentRepoPath || folder;
        return html`
            <span class="card-title">
                AI chat
                <small>Just you · This repo and its worktrees</small>
            </span>
            <${VirAiChatModelDefaults.assign({
                settings,
                folder: repo,
                origin: undefined,
            })}
                ${listen(VirAiChatModelDefaults.events.settingsChange, (event) => {
                    changeSettings(event.detail);
                })}
            ></${VirAiChatModelDefaults}>
            <${VirAiChatAuthDefaults.assign({
                settings,
                folder: repo,
            })}
                ${listen(VirAiChatAuthDefaults.events.settingsChange, (event) => {
                    changeSettings(event.detail);
                })}
            ></${VirAiChatAuthDefaults}>
        `;
    },
});

/** Saved methods and the default sign-in for each provider. */
export const authDefaultsSettingsSection = defineSettingsSection({
    pluginId: buildPluginId,
    name: 'auth-defaults',
    label: 'AI sign-in',
    navigation: {
        group: SettingsGroup.Automation,
        icon: LucideKeyRoundIcon,
    },
    searchTerms: [
        ...authSearchTerms,
        'default',
    ],
    isPerAccount: true,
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
            <${VirAiChatAuthMethods}></${VirAiChatAuthMethods}>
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
    label: 'Review & watch models',
    coreSection: SettingsSection.Ai,
    searchTerms: [
        ...searchTerms,
        'review',
        'manual review',
        'watch mode',
    ],
    isPerAccount: true,
    render({settings, changeSettings}) {
        return html`
            <span class="card-title">
                Review &amp; watch mode
                <small>Just you</small>
            </span>
            ${getObjectTypedKeys(pluginThreadModelLabels).map((origin) => {
                return html`
                    <${VirAiChatModelDefaults.assign({
                        settings,
                        folder: undefined,
                        origin,
                    })}
                        ${listen(VirAiChatModelDefaults.events.settingsChange, (event) => {
                            changeSettings(event.detail);
                        })}
                    ></${VirAiChatModelDefaults}>
                `;
            })}
        `;
    },
});
