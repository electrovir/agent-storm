import {defineOnboardingStep} from '@agent-storm/core/frontend';
import {html, listen} from 'element-vir';
import {BuildOnboardingStep, buildPluginId} from '../../build-api.js';
import {
    standaloneAuthMethodKinds,
    VirAiChatAuthMethodForm,
} from './vir-ai-chat-auth-method-form.element.js';
import {VirBackgroundAuthSetup} from './vir-background-auth-setup.element.js';

/** Asks for a first auth method, since no thread can run until Claude or Codex can log in. */
export const authMethodsOnboardingStep = defineOnboardingStep({
    pluginId: buildPluginId,
    name: BuildOnboardingStep.AuthMethods,
    title: 'Log in to Claude or Codex',
    doneText: 'Threads can log in now. Add more auth methods in Settings.',
    render({refreshStatus}) {
        return html`
            <p>
                Build threads run Claude and Codex. Add a plan login or an API key for at least one
                of them.
            </p>
            <${VirAiChatAuthMethodForm.assign({
                kinds: standaloneAuthMethodKinds,
                customProviderId: undefined,
                authMethod: undefined,
                authMethods: [],
                isCancelable: false,
            })}
                ${listen(VirAiChatAuthMethodForm.events.saved, async () => {
                    await refreshStatus();
                })}
            ></${VirAiChatAuthMethodForm}>
        `;
    },
});

/** Asks what manual reviews and watch mode run on and log in with, since they start on their own. */
export const backgroundAuthOnboardingStep = defineOnboardingStep({
    pluginId: buildPluginId,
    name: BuildOnboardingStep.BackgroundAuth,
    title: 'Pick what reviews run on',
    doneText:
        'Manual reviews and watch mode have a model and auth method. Change them in Settings.',
    showsScreenWhenDone: true,
    render({context, refreshStatus}) {
        return html`
            <p>Pick the model and auth method for manual reviews and for watch mode.</p>
            <${VirBackgroundAuthSetup.assign({
                context,
            })}
                ${listen(VirBackgroundAuthSetup.events.settingsSaved, async () => {
                    await refreshStatus();
                })}
            ></${VirBackgroundAuthSetup}>
        `;
    },
});
