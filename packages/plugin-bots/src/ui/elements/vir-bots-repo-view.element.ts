import {defineAppElement, type AppContext} from '@agent-storm/core/frontend';
import {extractErrorMessage} from '@augment-vir/common';
import {css, html, listen, nothing} from 'element-vir';
import {ViraButton, ViraEmphasis, ViraSize} from 'vira';
import {botsPluginId, type BotRepo} from '../../bots-api.js';
import {botsClient} from '../../util/bots-client.js';
import {createBusyAction} from '../../util/busy-action.js';
import {listErrorTag, renderTag} from './bots-display.js';
import {botViewStyles} from './bots-styles.js';

/**
 * An enabled repo's `.agent-storm/agent-storm.config` file, while the repo has no bot to show, such
 * as when its bots couldn't be listed.
 */
export const VirBotsRepoView = defineAppElement<{
    context: AppContext;
    repo: Readonly<BotRepo>;
}>()({
    tagName: 'vir-bots-repo-view',
    state() {
        return {
            config: undefined as Readonly<{contents: string}> | undefined,
            error: undefined as string | undefined,
            isBusy: false,
        };
    },
    styles: css`
        :host {
            display: block;
        }

        ${botViewStyles}
    `,
    init({inputs, updateState}) {
        botsClient
            .call('readConfigFile', {
                repoPath: inputs.repo.repoPath,
            })
            .then((config) => {
                updateState({
                    config,
                });
            })
            .catch((error: unknown) => {
                updateState({
                    error: extractErrorMessage(error),
                });
            });
    },
    render({inputs, state, updateState, host}) {
        const act = createBusyAction({
            host,
            updateState,
        });

        return html`
            <div class="view">
                <div class="header">
                    <h2>${inputs.repo.name}</h2>
                    ${inputs.repo.listError ? renderTag(listErrorTag) : nothing}
                </div>
                <div class="faint">${inputs.repo.configPath}</div>
                ${state.error
                    ? html`
                          <div class="error">${state.error}</div>
                      `
                    : nothing}
                ${inputs.repo.listError
                    ? html`
                          <div class="error">${inputs.repo.listError}</div>
                      `
                    : inputs.repo.bots.length
                      ? html`
                            <div class="actions">
                                ${inputs.repo.bots.map((bot) => {
                                    return html`
                                        <${ViraButton.assign({
                                            text: bot.name,
                                            buttonSize: ViraSize.Small,
                                            buttonEmphasis: ViraEmphasis.Subtle,
                                        })}
                                            ${listen('click', () => {
                                                host.instanceInputs.context.navigate([
                                                    botsPluginId,
                                                    bot.botId,
                                                ]);
                                            })}
                                        ></${ViraButton}>
                                    `;
                                })}
                            </div>
                        `
                      : html`
                            <div class="faint">The config lists no bots.</div>
                        `}
                <div class="actions">
                    <${ViraButton.assign({
                        text: 'Refresh',
                        buttonSize: ViraSize.Small,
                        buttonEmphasis: ViraEmphasis.Subtle,
                        isDisabled: state.isBusy,
                    })}
                        ${listen('click', async () => {
                            if (host.instanceState.isBusy) {
                                return;
                            }
                            await act(async () => {
                                const [config] = await Promise.all([
                                    botsClient.call('readConfigFile', {
                                        repoPath: host.instanceInputs.repo.repoPath,
                                    }),
                                    botsClient.call('refresh', {}),
                                ]);
                                updateState({
                                    config,
                                });
                            });
                        })}
                    ></${ViraButton}>
                </div>
                ${state.config
                    ? html`
                          <pre>${state.config.contents}</pre>
                      `
                    : state.error
                      ? nothing
                      : html`
                            <div class="faint">Loading…</div>
                        `}
            </div>
        `;
    },
});
