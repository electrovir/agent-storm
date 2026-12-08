import {settingsEndpoint, type Settings} from '@agent-storm/common';
import {defineAppElement, fetchApi, type AppContext} from '@agent-storm/core/frontend';
import {extractErrorMessage, getObjectTypedKeys, pickObjectKeys} from '@augment-vir/common';
import {HttpMethod} from '@rest-vir/api';
import {css, defineElementEvent, html, listen, nothing} from 'element-vir';
import {pluginThreadModelLabels} from '../../util/model-default-settings.js';
import {VirAiChatModelDefaults} from './vir-ai-chat-model-defaults.element.js';

/** Setup's editor for the model and auth method of each kind of background thread. */
export const VirBackgroundAuthSetup = defineAppElement<{
    context: AppContext;
}>()({
    tagName: 'vir-background-auth-setup',
    events: {
        settingsSaved: defineElementEvent<void>(),
    },
    state() {
        return {
            /** Undefined until it loads. */
            settings: undefined as Settings | undefined,
            error: '',
        };
    },
    init({updateState}) {
        async function load() {
            try {
                updateState({
                    settings: await fetchApi(settingsEndpoint, HttpMethod.Get),
                });
            } catch (error) {
                updateState({
                    error: extractErrorMessage(error),
                });
            }
        }
        void load();
    },
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            gap: 16px;
        }
    `,
    render({inputs, state, updateState, dispatch, events}) {
        if (state.error) {
            return html`
                <p>${state.error}</p>
            `;
        }
        const settings = state.settings;
        if (!settings) {
            return nothing;
        }
        return getObjectTypedKeys(pluginThreadModelLabels).map((origin) => {
            return html`
                <${VirAiChatModelDefaults.assign({
                    context: inputs.context,
                    settings,
                    folderPicker: undefined,
                    origin,
                })}
                    ${listen(VirAiChatModelDefaults.events.settingsChange, async (event) => {
                        updateState({
                            settings: event.detail(settings),
                            error: '',
                        });
                        try {
                            await fetchApi(settingsEndpoint, HttpMethod.Patch, {
                                requestData: pickObjectKeys(
                                    event.detail(await fetchApi(settingsEndpoint, HttpMethod.Get)),
                                    [
                                        'accountPluginSettings',
                                    ],
                                ),
                            });
                            dispatch(
                                new events.settingsSaved({
                                    detail: undefined,
                                }),
                            );
                        } catch (error) {
                            updateState({
                                error: extractErrorMessage(error),
                            });
                        }
                    })}
                ></${VirAiChatModelDefaults}>
            `;
        });
    },
});
