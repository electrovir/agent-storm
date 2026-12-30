import {defineAppElement, spinAnimationCss, spinKeyframesCss} from '@agent-storm/core/frontend';
import {css, html, listen, nothing} from 'element-vir';
import {
    createSizedIcon,
    LucideLoaderIcon,
    ViraButton,
    ViraColorVariant,
    ViraIcon,
    ViraSize,
} from 'vira';
import {BotUpdateStep} from '../../bots-api.js';
import {botsClient} from '../../util/bots-client.js';
import {createBusyAction} from '../../util/busy-action.js';
import {botViewStyles} from './bots-styles.js';

const updateStepLabels: Readonly<Record<BotUpdateStep, string>> = {
    [BotUpdateStep.WaitingForRuns]: 'Waiting for running bots to finish…',
    [BotUpdateStep.Waiting]: 'Waiting…',
    [BotUpdateStep.Cloning]: 'Cloning the default branch…',
    [BotUpdateStep.Pulling]: 'Pulling the latest changes…',
    [BotUpdateStep.RunningSetup]: 'Running the setup command…',
    [BotUpdateStep.ListingBots]: 'Listing bots…',
};

const loadingIcon = ViraIcon.assign({
    icon: createSizedIcon(LucideLoaderIcon, 14),
});

/**
 * A spinner beside what a repo's bot update is doing, with a button that stops the running bots
 * while the update waits for them.
 */
export const VirBotsUpdateStatus = defineAppElement<{
    repoPath: string;
    updateStep: BotUpdateStep;
}>()({
    tagName: 'vir-bots-update-status',
    state() {
        return {
            error: undefined as string | undefined,
            isBusy: false,
        };
    },
    styles: css`
        ${spinKeyframesCss}
        ${botViewStyles}
        :host {
            display: flex;
            flex-direction: column;
            align-items: flex-start;
            gap: 6px;
            overflow-wrap: anywhere;
        }
        .status {
            display: flex;
            align-items: center;
            gap: 6px;
        }
        .spinner {
            flex-shrink: 0;
            ${spinAnimationCss}
        }
    `,
    render({inputs, state, updateState, host}) {
        const act = createBusyAction({
            host,
            updateState,
        });
        return html`
            <div class="status" role="status">
                <${loadingIcon} class="spinner"></${ViraIcon}>
                ${updateStepLabels[inputs.updateStep]}
            </div>
            ${inputs.updateStep === BotUpdateStep.WaitingForRuns
                ? html`
                      <${ViraButton.assign({
                          text: 'Stop bots and update now',
                          buttonSize: ViraSize.Small,
                          color: ViraColorVariant.Danger,
                          isDisabled: state.isBusy,
                      })}
                          ${listen('click', async () => {
                              await act(async () => {
                                  await botsClient.call('stopRunsForUpdate', {
                                      folder: inputs.repoPath,
                                  });
                              });
                          })}
                      ></${ViraButton}>
                      ${state.error
                          ? html`
                                <div class="error" role="alert">${state.error}</div>
                            `
                          : nothing}
                  `
                : nothing}
        `;
    },
});
