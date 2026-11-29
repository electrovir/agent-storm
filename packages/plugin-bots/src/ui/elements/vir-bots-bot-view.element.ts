import {environmentShape} from '@agent-storm/bot/src/protocol.js';
import {defineAppElement, formatLocalTime, type AppContext} from '@agent-storm/core/frontend';
import {assertWrap, check} from '@augment-vir/assert';
import {extractErrorMessage, omitObjectKeys} from '@augment-vir/common';
import {css, html, listen, nothing} from 'element-vir';
import {checkValidShape} from 'object-shape-tester';
import {
    ViraButton,
    ViraCheckbox,
    ViraCollapsibleCard,
    ViraEmphasis,
    ViraForm,
    ViraInput,
    ViraJsonForm,
    ViraSize,
    viraThemeByKeys,
    type ViraJsonSchema,
} from 'vira';
import {
    BotState,
    type BotInfo,
    type BotQuestion,
    type BotRepo,
    type BotRun,
} from '../../bots-api.js';
import {botsClient} from '../../util/bots-client.js';
import {createBusyAction} from '../../util/busy-action.js';
import {
    BotSettingsField,
    createBotSettingsFields,
    readBotSettingsFields,
    type BotSettingsFields,
} from './bot-settings-fields.js';
import {botStateTags, renderTag, runStatusTags} from './bots-display.js';
import {botViewStyles} from './bots-styles.js';
import {VirBotsTimeUntil} from './vir-bots-time-until.element.js';

/**
 * A run with nothing to show beyond its status. Consecutive ones with the same status collapse into
 * one row.
 */
function isQuietRun(run: Readonly<BotRun>) {
    return !run.error && !run.reports.length && !run.startedThreadIds.length;
}

/** One bot's Bot tab: its controls, settings, questions, and run history. */
export const VirBotsBotView = defineAppElement<{
    context: AppContext;
    repo: Readonly<BotRepo>;
    bot: Readonly<BotInfo>;
    /** The bot's unanswered questions. */
    questions: ReadonlyArray<Readonly<BotQuestion>>;
}>()({
    tagName: 'vir-bots-bot-view',
    state() {
        return {
            /** The form as the user changed it, until it's saved. */
            editedFields: undefined as BotSettingsFields | undefined,
            /** The environment variables as the user changed them, until they're saved. */
            editedEnv: undefined as Readonly<Record<string, string>> | undefined,
            runs: [] as ReadonlyArray<Readonly<BotRun>>,
            /** What the user typed as each question's answer, by question id. */
            answers: {} as Readonly<Record<string, string>>,
            error: undefined as string | undefined,
            isBusy: false,
            removeRunsListener: undefined as (() => void) | undefined,
        };
    },
    styles: css`
        :host {
            display: block;
        }

        ${botViewStyles}

        .view {
            max-width: 640px;
        }

        .title {
            display: flex;
            flex-direction: column;
        }

        .question,
        .run {
            display: flex;
            flex-direction: column;
            gap: 6px;
            padding: 8px;
            border-radius: 4px;
            background-color: ${viraThemeByKeys.grey['behind-fg']['small-body'].background.value};
        }

        .question {
            background-color: ${viraThemeByKeys.yellow['behind-fg']['small-body'].background.value};
        }

        .env {
            display: flex;
            flex-direction: column;
            gap: 4px;
        }

        .runs {
            display: flex;
            flex-direction: column;
            gap: 6px;
        }

        ul {
            margin: 0;
            padding-left: 20px;
        }
    `,
    init({inputs, updateState, host}) {
        function loadRuns() {
            botsClient
                .call('readRuns', {
                    botId: host.instanceInputs.bot.botId,
                })
                .then(({runs}) => {
                    updateState({
                        runs,
                    });
                })
                .catch((error: unknown) => {
                    updateState({
                        error: extractErrorMessage(error),
                    });
                });
        }

        updateState({
            removeRunsListener: botsClient.listen('runsChanged', ({botId}) => {
                if (botId === host.instanceInputs.bot.botId) {
                    loadRuns();
                }
            }),
        });
        loadRuns();
        /** The shell tab joins the bot's tabs once its session exists. */
        botsClient
            .call('ensureBotShell', {
                botId: inputs.bot.botId,
            })
            .catch((error: unknown) => {
                updateState({
                    error: extractErrorMessage(error),
                });
            });
    },
    cleanup({state}) {
        state.removeRunsListener?.();
    },
    render({inputs, state, updateState, host}) {
        const act = createBusyAction({
            host,
            updateState,
        });

        /** The saved settings, unless the user changed them. */
        function readFields() {
            return (
                host.instanceState.editedFields || createBotSettingsFields(host.instanceInputs.bot)
            );
        }

        async function answer(questionId: string, answerText: string | undefined) {
            await act(async () => {
                await botsClient.call('answerQuestion', {
                    questionId,
                    answer: answerText,
                });
                updateState({
                    answers: omitObjectKeys(host.instanceState.answers, [
                        questionId,
                    ]),
                });
            });
        }

        return html`
            <div class="view">
                <div class="title">
                    <div class="header">
                        <h2>${inputs.bot.name}</h2>
                        <${ViraCheckbox.assign({
                            label: 'Enabled',
                            value: inputs.bot.settings.isEnabled,
                            useHorizontalLabel: true,
                            fillWhenChecked: true,
                            fillWhenUnchecked: true,
                            isDisabled: state.isBusy,
                        })}
                            ${listen(ViraCheckbox.events.valueChange, async (event) => {
                                await act(async () => {
                                    await botsClient.call('updateBotSettings', {
                                        botId: host.instanceInputs.bot.botId,
                                        settings: {
                                            ...host.instanceInputs.bot.settings,
                                            isEnabled: event.detail,
                                        },
                                        env: undefined,
                                    });
                                });
                            })}
                        ></${ViraCheckbox}>
                        ${inputs.bot.state === BotState.Off
                            ? nothing
                            : renderTag(botStateTags[inputs.bot.state])}
                        ${inputs.bot.nextRunAt
                            ? html`
                                  <span class="faint">
                                      Next run in
                                      <${VirBotsTimeUntil.assign({
                                          time: inputs.bot.nextRunAt,
                                      })}></${VirBotsTimeUntil}>
                                  </span>
                              `
                            : nothing}
                    </div>
                    <span class="faint">${inputs.repo.name}</span>
                </div>
                ${inputs.bot.description
                    ? html`
                          <div>${inputs.bot.description}</div>
                      `
                    : nothing}
                ${inputs.bot.loadError
                    ? html`
                          <div class="error">${inputs.bot.loadError}</div>
                      `
                    : nothing}
                <div class="actions">
                    <${ViraButton.assign({
                        text: 'Run now',
                        buttonSize: ViraSize.Small,
                        isDisabled:
                            state.isBusy ||
                            !!inputs.bot.loadError ||
                            inputs.bot.state === BotState.Running,
                    })}
                        ${listen('click', async () => {
                            if (
                                host.instanceState.isBusy ||
                                host.instanceInputs.bot.loadError ||
                                host.instanceInputs.bot.state === BotState.Running
                            ) {
                                return;
                            }
                            await act(async () => {
                                await botsClient.call('runNow', {
                                    botId: inputs.bot.botId,
                                });
                            });
                        })}
                    ></${ViraButton}>
                </div>
                ${state.error
                    ? html`
                          <div class="error">${state.error}</div>
                      `
                    : nothing}
                ${inputs.questions.map((question) => {
                    const typed = state.answers[question.questionId] || '';
                    return html`
                        <div class="question">
                            <div>${question.question}</div>
                            <div class="actions">
                                ${question.options.map((option) => {
                                    return html`
                                        <${ViraButton.assign({
                                            text: option,
                                            buttonSize: ViraSize.Small,
                                            isDisabled: state.isBusy,
                                        })}
                                            ${listen('click', async () => {
                                                await answer(question.questionId, option);
                                            })}
                                        ></${ViraButton}>
                                    `;
                                })}
                                ${question.isFreeTextAllowed
                                    ? html`
                                          <${ViraInput.assign({
                                              value: typed,
                                              placeholder: 'Your answer',
                                          })}
                                              ${listen(ViraInput.events.valueChange, (event) => {
                                                  updateState({
                                                      answers: {
                                                          ...host.instanceState.answers,
                                                          [question.questionId]: event.detail,
                                                      },
                                                  });
                                              })}
                                          ></${ViraInput}>
                                          <${ViraButton.assign({
                                              text: 'Send',
                                              buttonSize: ViraSize.Small,
                                              isDisabled: state.isBusy || !typed.trim(),
                                          })}
                                              ${listen('click', async () => {
                                                  const text = (
                                                      host.instanceState.answers[
                                                          question.questionId
                                                      ] || ''
                                                  ).trim();
                                                  if (!text) {
                                                      return;
                                                  }
                                                  await answer(question.questionId, text);
                                              })}
                                          ></${ViraButton}>
                                      `
                                    : nothing}
                                <${ViraButton.assign({
                                    text: 'Dismiss',
                                    buttonSize: ViraSize.Small,
                                    buttonEmphasis: ViraEmphasis.Subtle,
                                    isDisabled: state.isBusy,
                                })}
                                    ${listen('click', async () => {
                                        await answer(question.questionId, undefined);
                                    })}
                                ></${ViraButton}>
                            </div>
                        </div>
                    `;
                })}
                <${ViraCollapsibleCard.assign({})}>
                    <h3 slot=${ViraCollapsibleCard.slotNames['vira-collapsible-card-header']}>
                        Settings
                    </h3>
                    <${ViraForm.assign({
                        fields: readFields(),
                    })}
                        ${listen(ViraForm.events.valueChange, (event) => {
                            if (!check.isEnumValue(event.detail.key, BotSettingsField)) {
                                return;
                            }
                            updateState({
                                editedFields: {
                                    ...readFields(),
                                    [event.detail.key]: event.detail,
                                },
                            });
                        })}
                    ></${ViraForm}>
                    <div class="env">
                        <span>Environment variables</span>
                        <span class="faint">
                            Set on the bot's command and its AI threads. A provider API key, such as
                            ANTHROPIC_API_KEY or OPENAI_API_KEY, replaces the provider's own login.
                        </span>
                        <${ViraJsonForm.assign({
                            value: state.editedEnv ?? inputs.bot.env,
                            schema: {
                                type: 'object',
                                additionalProperties: {
                                    type: 'string',
                                },
                            } satisfies ViraJsonSchema,
                            isDisabled: state.isBusy,
                        })}
                            ${listen(ViraJsonForm.events.valueChange, (event) => {
                                if (checkValidShape(event.detail, environmentShape)) {
                                    updateState({
                                        editedEnv: event.detail,
                                    });
                                }
                            })}
                        ></${ViraJsonForm}>
                    </div>
                    <div class="actions">
                        <${ViraButton.assign({
                            text: 'Save settings',
                            buttonSize: ViraSize.Small,
                            isDisabled: state.isBusy,
                        })}
                            ${listen('click', async () => {
                                await act(async () => {
                                    await botsClient.call('updateBotSettings', {
                                        botId: host.instanceInputs.bot.botId,
                                        settings: readBotSettingsFields({
                                            fields: readFields(),
                                            bot: host.instanceInputs.bot,
                                        }),
                                        env: host.instanceState.editedEnv,
                                    });
                                    updateState({
                                        editedFields: undefined,
                                        editedEnv: undefined,
                                    });
                                });
                            })}
                        ></${ViraButton}>
                    </div>
                </${ViraCollapsibleCard}>
                <h3>Runs</h3>
                <div class="runs">
                    ${state.runs.length
                        ? state.runs
                              .reduce(
                                  (groups: ReadonlyArray<ReadonlyArray<Readonly<BotRun>>>, run) => {
                                      const lastGroup = groups.at(-1);
                                      return lastGroup?.[0] &&
                                          lastGroup[0].status === run.status &&
                                          isQuietRun(lastGroup[0]) &&
                                          isQuietRun(run)
                                          ? [
                                                ...groups.slice(0, -1),
                                                [
                                                    ...lastGroup,
                                                    run,
                                                ],
                                            ]
                                          : [
                                                ...groups,
                                                [
                                                    run,
                                                ],
                                            ];
                                  },
                                  [],
                              )
                              .map((group) => {
                                  const run = assertWrap.isDefined(group[0]);
                                  return html`
                                      <div class="run">
                                          <div class="header">
                                              ${renderTag(runStatusTags[run.status])}
                                              ${group.length > 1
                                                  ? html`
                                                        <span>×${group.length}</span>
                                                    `
                                                  : nothing}
                                              <span class="faint">
                                                  ${formatLocalTime(run.startedAt, {
                                                      month: 'short',
                                                      day: 'numeric',
                                                      hour: 'numeric',
                                                      minute: '2-digit',
                                                      hourCycle: inputs.context.hourCycle,
                                                  })}
                                              </span>
                                          </div>
                                          ${run.error
                                              ? html`
                                                    <div class="error">${run.error}</div>
                                                `
                                              : nothing}
                                          ${run.reports.length
                                              ? html`
                                                    <ul>
                                                        ${run.reports.map((line) => {
                                                            return html`
                                                                <li>${line}</li>
                                                            `;
                                                        })}
                                                    </ul>
                                                `
                                              : nothing}
                                          ${run.startedThreadIds.length
                                              ? html`
                                                    <div class="faint">
                                                        Started ${run.startedThreadIds.length}
                                                        sidebar
                                                        thread${run.startedThreadIds.length > 1
                                                            ? 's'
                                                            : ''}.
                                                    </div>
                                                `
                                              : nothing}
                                      </div>
                                  `;
                              })
                        : html`
                              <div class="faint">No runs yet.</div>
                          `}
                </div>
            </div>
        `;
    },
});
