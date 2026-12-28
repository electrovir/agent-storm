import {environmentShape} from '@agent-storm/bot/src/protocol.js';
import {defineAppElement, settingsCardCss, VirSettingsRow} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {extractErrorMessage, PromiseQueue} from '@augment-vir/common';
import {css, defineElementEvent, html, listen, nothing} from 'element-vir';
import {checkValidShape} from 'object-shape-tester';
import {
    ViraButton,
    ViraDropdown,
    ViraEmphasis,
    ViraForm,
    ViraFormFieldType,
    ViraJsonForm,
    ViraSize,
    type ViraJsonSchema,
} from 'vira';
import {BotInstallAction, type BotSettings, type BotsState} from '../../bots-api.js';
import {setBotArgValue} from '../../util/bot-args.js';
import {botsClient} from '../../util/bots-client.js';
import {createBusyAction} from '../../util/busy-action.js';
import {
    BotSettingsField,
    createBotArgFields,
    createBotSettingsFields,
    readBotSettingsFields,
    type BotSettingsFields,
} from './bot-settings-fields.js';
import {botViewStyles} from './bots-styles.js';

/** Saves run one at a time so an older save can't land after a newer one. */
const saveQueue = new PromiseQueue();

/** The Bots page of the Settings modal: a bot picker, then the picked bot's settings. */
export const VirBotsSettings = defineAppElement<{
    /** Unset, or a bot that no longer exists, picks the first bot. */
    botId: string | undefined;
}>()({
    tagName: 'vir-bots-settings',
    events: {
        botSelect: defineElementEvent<string>(),
    },
    state() {
        return {
            /** Undefined until the first read answers. */
            botsState: undefined as Readonly<BotsState> | undefined,
            /** The bot the edits below belong to. */
            editedBotId: undefined as string | undefined,
            /** The form as the user typed it, so a save's refresh doesn't rewrite what's typed. */
            editedFields: undefined as BotSettingsFields | undefined,
            /** The environment variables as the user changed them. */
            editedEnv: undefined as Readonly<Record<string, string>> | undefined,
            /** The arg values as the user changed them. */
            editedArgValues: undefined as BotSettings['argValues'],
            isBusy: false,
            error: undefined as string | undefined,
            removers: [] as ReadonlyArray<() => void>,
        };
    },
    init({updateState}) {
        async function load() {
            try {
                updateState({
                    botsState: await botsClient.call('readState', {}),
                });
            } catch (error) {
                updateState({
                    error: extractErrorMessage(error),
                });
            }
        }

        updateState({
            removers: [
                botsClient.listen('stateChanged', load),
                botsClient.listenToReconnect(load),
            ],
        });
        void load();
    },
    cleanup({state}) {
        state.removers.forEach((remove) => {
            remove();
        });
    },
    styles: css`
        ${settingsCardCss}
        ${botViewStyles}

        :host {
            display: flex;
            flex-direction: column;
            gap: 16px;
        }

        .view {
            padding: 12px 16px;
        }

        .field-group {
            display: flex;
            flex-direction: column;
            gap: 4px;
        }
    `,
    render({inputs, state, updateState, dispatch, events, host}) {
        const bots = (state.botsState?.repos || []).flatMap((repo) => {
            return repo.bots.map((bot) => {
                return {
                    repo,
                    bot,
                };
            });
        });
        const {bot, repo} = bots.find((entry) => entry.bot.botId === inputs.botId) || bots[0] || {};
        const isUpdateDisabled = state.isBusy || !!repo?.updateStep;
        const act = createBusyAction({
            host,
            updateState,
        });
        const edits =
            bot && state.editedBotId === bot.botId
                ? {
                      fields: state.editedFields,
                      env: state.editedEnv,
                      argValues: state.editedArgValues,
                  }
                : undefined;
        const fields = edits?.fields || (bot ? createBotSettingsFields(bot) : undefined);
        const argValues = edits?.argValues || bot?.settings.argValues;

        /** Saves on every change, like the rest of Settings. */
        async function save(
            change: Readonly<{
                fields: BotSettingsFields;
                env: Readonly<Record<string, string>> | undefined;
                argValues: BotSettings['argValues'];
            }>,
        ) {
            if (!bot) {
                return;
            }
            updateState({
                editedBotId: bot.botId,
                editedFields: change.fields,
                editedEnv: change.env,
                editedArgValues: change.argValues,
                error: undefined,
            });
            await saveQueue.add(async () => {
                try {
                    await botsClient.call('updateBotSettings', {
                        botId: bot.botId,
                        settings: {
                            ...readBotSettingsFields({
                                fields: change.fields,
                                bot,
                            }),
                            argValues: change.argValues || bot.settings.argValues,
                        },
                        env: change.env,
                    });
                } catch (error) {
                    updateState({
                        error: extractErrorMessage(error),
                    });
                }
            });
        }

        return html`
            <div class="card">
                <${VirSettingsRow.assign({
                    rowTitle: 'Bot',
                    description: state.botsState
                        ? bots.length
                            ? 'The bot whose settings to change.'
                            : 'Install a bot in the Bots tab to change its settings.'
                        : 'Loading...',
                })}>
                    <${ViraDropdown.assign({
                        options: bots.map((entry) => {
                            return {
                                value: entry.bot.botId,
                                label: `${entry.repo.name}: ${entry.bot.name}`,
                            };
                        }),
                        selected: bot
                            ? [
                                  bot.botId,
                              ]
                            : [],
                        placeholder: 'Pick a bot...',
                        isSearchable: true,
                    })}
                        ${listen(ViraDropdown.events.selectedValuesChange, (event) => {
                            const botId = event.detail[0];
                            if (check.isString(botId)) {
                                dispatch(
                                    new events.botSelect({
                                        detail: botId,
                                    }),
                                );
                            }
                        })}
                    ></${ViraDropdown}>
                </${VirSettingsRow}>
            </div>
            ${state.error
                ? html`
                      <div class="error">${state.error}</div>
                  `
                : nothing}
            ${bot && repo && fields
                ? html`
                      <div class="card">
                          <div class="view">
                              <div class="actions">
                                  <${ViraForm.assign({
                                      fields: {
                                          isAutoUpdateEnabled: {
                                              type: ViraFormFieldType.Checkbox,
                                              label: 'Update daily for all bots in this repo',
                                              value: repo.isAutoUpdateEnabled,
                                          },
                                      },
                                      horizontalCheckboxes: true,
                                      isDisabled: isUpdateDisabled,
                                  })}
                                      ${listen(ViraForm.events.valueChange, async (event) => {
                                          await act(async () => {
                                              await botsClient.call('setAutoUpdate', {
                                                  folder: repo.repoPath,
                                                  isEnabled: event.detail.value === true,
                                              });
                                          });
                                      })}
                                  ></${ViraForm}>
                                  <${ViraButton.assign({
                                      text: repo.updateStep ? 'Updating…' : 'Update now',
                                      buttonSize: ViraSize.Small,
                                      buttonEmphasis: ViraEmphasis.Subtle,
                                      isDisabled: isUpdateDisabled,
                                  })}
                                      ${listen('click', async () => {
                                          if (isUpdateDisabled) {
                                              return;
                                          }
                                          await act(async () => {
                                              await botsClient.call('changeInstallation', {
                                                  folder: repo.repoPath,
                                                  action: BotInstallAction.Update,
                                              });
                                          });
                                      })}
                                  ></${ViraButton}>
                              </div>
                              <div class="faint">
                                  Updates pull the default branch and rerun worktree setup in
                                  ${repo.checkout}.
                              </div>
                          </div>
                          <div class="view">
                              <${ViraForm.assign({
                                  fields,
                              })}
                                  ${listen(ViraForm.events.valueChange, async (event) => {
                                      if (!check.isEnumValue(event.detail.key, BotSettingsField)) {
                                          return;
                                      }
                                      await save({
                                          fields: {
                                              ...fields,
                                              [event.detail.key]: event.detail,
                                          },
                                          env: edits?.env,
                                          argValues: edits?.argValues,
                                      });
                                  })}
                              ></${ViraForm}>
                              ${bot.args.length
                                  ? html`
                                        <div class="field-group">
                                            <span>Arguments</span>
                                            <span class="faint">
                                                Passed to the bot on every run. A required one left
                                                unset keeps the bot from running.
                                            </span>
                                            <${ViraForm.assign({
                                                fields: createBotArgFields({
                                                    bot,
                                                    argValues,
                                                }),
                                            })}
                                                ${listen(
                                                    ViraForm.events.valueChange,
                                                    async (event) => {
                                                        await save({
                                                            fields,
                                                            env: edits?.env,
                                                            argValues: setBotArgValue({
                                                                argValues,
                                                                name: event.detail.key,
                                                                value: event.detail.value,
                                                            }),
                                                        });
                                                    },
                                                )}
                                            ></${ViraForm}>
                                        </div>
                                    `
                                  : nothing}
                              <div class="field-group">
                                  <span>Environment variables</span>
                                  <span class="faint">
                                      Set on the bot's command and its AI threads. A provider API
                                      key, such as ANTHROPIC_API_KEY or OPENAI_API_KEY, replaces the
                                      provider's own login.
                                  </span>
                                  <${ViraJsonForm.assign({
                                      value: edits?.env || bot.env,
                                      schema: {
                                          type: 'object',
                                          additionalProperties: {
                                              type: 'string',
                                          },
                                      } satisfies ViraJsonSchema,
                                  })}
                                      ${listen(ViraJsonForm.events.valueChange, async (event) => {
                                          if (checkValidShape(event.detail, environmentShape)) {
                                              await save({
                                                  fields,
                                                  env: event.detail,
                                                  argValues: edits?.argValues,
                                              });
                                          }
                                      })}
                                  ></${ViraJsonForm}>
                              </div>
                          </div>
                      </div>
                  `
                : nothing}
        `;
    },
});
