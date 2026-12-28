import {
    defineAppElement,
    isAdminLoggedIn,
    spinAnimationCss,
    spinKeyframesCss,
} from '@agent-storm/core/frontend';
import {css, html, listen, nothing} from 'element-vir';
import {
    createSizedIcon,
    LucideLoaderIcon,
    ViraButton,
    ViraColorVariant,
    ViraIcon,
    ViraSize,
    viraThemeByKeys,
} from 'vira';
import {BotInstallAction, BotUpdateStep, type BotRepo} from '../../bots-api.js';
import {botsClient} from '../../util/bots-client.js';
import {createBusyAction} from '../../util/busy-action.js';
import {botViewStyles} from './bots-styles.js';

const installActionColors: Readonly<Record<BotInstallAction, ViraColorVariant>> = {
    [BotInstallAction.Install]: ViraColorVariant.Positive,
    [BotInstallAction.Dismiss]: ViraColorVariant.Danger,
    [BotInstallAction.Uninstall]: ViraColorVariant.Danger,
    [BotInstallAction.Update]: ViraColorVariant.Danger,
};

const updateStepLabels: Readonly<Record<BotUpdateStep, string>> = {
    [BotUpdateStep.Waiting]: 'Waiting…',
    [BotUpdateStep.Cloning]: 'Cloning the default branch…',
    [BotUpdateStep.Pulling]: 'Pulling the latest changes…',
    [BotUpdateStep.RunningSetup]: 'Running the setup command…',
    [BotUpdateStep.ListingBots]: 'Listing bots…',
};

const loadingIcon = ViraIcon.assign({
    icon: createSizedIcon(LucideLoaderIcon, 14),
});

export const VirBotsInstall = defineAppElement<{
    repo: Readonly<BotRepo>;
    isListingInstalledBots?: boolean | undefined;
}>()({
    tagName: 'vir-bots-install',
    state() {
        return {
            error: undefined as string | undefined,
            isBusy: false,
        };
    },
    styles: css`
        ${botViewStyles}
        ${spinKeyframesCss}
        .spinner {
            ${spinAnimationCss}
        }
        :host {
            display: block;
            overflow-wrap: anywhere;
        }
        .pending {
            display: flex;
            flex-direction: column;
            gap: 4px;
            margin: 0 8px 0 var(--bot-indent, 20px);
            padding: 4px 0 7px;
            font-weight: 400;
            border-bottom: 1px solid
                ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
        }
        .status {
            padding: 4px 8px 4px var(--bot-indent, 20px);
        }
        .updating {
            display: flex;
            align-items: center;
            gap: 6px;
        }
    `,
    render({inputs, state, updateState, host}) {
        if (!isAdminLoggedIn()) {
            return nothing;
        }
        const act = createBusyAction({
            host,
            updateState,
        });
        function button({
            name,
            action,
            text,
        }: Readonly<{
            name?: string | undefined;
            action: BotInstallAction;
            text: string;
        }>) {
            return html`
                <${ViraButton.assign({
                    text,
                    buttonSize: ViraSize.Small,
                    color: installActionColors[action],
                    isDisabled: state.isBusy || !!inputs.repo.updateStep,
                })}
                    ${listen('click', async () => {
                        if (inputs.repo.updateStep || host.instanceState.isBusy) {
                            return;
                        }
                        await act(async () => {
                            await botsClient.call('changeInstallation', {
                                folder: inputs.repo.repoPath,
                                action,
                                name,
                            });
                        });
                    })}
                ></${ViraButton}>
            `;
        }
        return html`
            ${inputs.isListingInstalledBots
                ? html`
                      <div class="view">
                          <h3>${inputs.repo.name}</h3>
                          <div class="faint">
                              ${inputs.repo.isInstalled
                                  ? inputs.repo.checkout
                                  : inputs.repo.repoPath}
                          </div>
                          ${inputs.repo.bots.map(({name}) => {
                              return html`
                                  <div class="actions">
                                      ${name}${button({
                                          name,
                                          action: BotInstallAction.Uninstall,
                                          text: 'Uninstall',
                                      })}
                                  </div>
                              `;
                          })}
                      </div>
                  `
                : nothing}
            ${inputs.repo.updateStep
                ? html`
                      <div class="status updating" role="status">
                          <${loadingIcon} class="spinner"></${ViraIcon}>
                          ${updateStepLabels[inputs.repo.updateStep]}
                      </div>
                  `
                : nothing}
            ${!inputs.repo.updateStep && (inputs.repo.listError || state.error)
                ? html`
                      <div class="status error">${inputs.repo.listError || state.error}</div>
                  `
                : nothing}
            ${inputs.repo.listError && !inputs.repo.pendingBots.length
                ? html`
                      <div class="status">
                          ${button({
                              action: BotInstallAction.Install,
                              text: 'Retry setup',
                          })}
                      </div>
                  `
                : nothing}
            ${(inputs.repo.needsInstall
                ? [
                      {
                          name: '',
                          error: undefined,
                      },
                  ]
                : inputs.repo.pendingBots
            ).map(({name, error}) => {
                return html`
                    <div class="pending">
                        <span>${name || 'List bots'}</span>
                        ${error && !inputs.repo.updateStep && !state.error
                            ? html`
                                  <div class="error" role="alert">${error}</div>
                              `
                            : nothing}
                        <div class="actions">
                            ${inputs.repo.dismissed.includes(name)
                                ? nothing
                                : button({
                                      name,
                                      action: BotInstallAction.Dismiss,
                                      text: 'Dismiss',
                                  })}
                            ${button({
                                name,
                                action: BotInstallAction.Install,
                                text: error ? 'Retry' : name ? 'Install' : 'Set up',
                            })}
                        </div>
                    </div>
                `;
            })}
        `;
    },
});
