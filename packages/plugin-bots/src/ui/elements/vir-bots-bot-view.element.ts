import {mergeBotAi} from '@agent-storm/bot/src/bot-ai.js';
import {AiProvider, ThreadOrigin} from '@agent-storm/common';
import {
    createSettingsTarget,
    defineAppElement,
    formatLocalTime,
    type AppContext,
} from '@agent-storm/core/frontend';
import {
    listAuthMethodCandidates,
    readAuthDefaults,
    VirAiChatAuthPicker,
    VirAiChatModelPicker,
} from '@agent-storm/plugin-build';
import {AuthScope, type ChatThreadId} from '@agent-storm/plugin-build/src/build-api.js';
import {
    extractErrorMessage,
    mapEnumToObject,
    omitObjectKeys,
    pickObjectKeys,
} from '@augment-vir/common';
import {css, html, listen, nothing} from 'element-vir';
import {
    createSizedIcon,
    LucideRotateCcwIcon,
    LucideSettingsIcon,
    tooltip,
    ViraButton,
    ViraCheckbox,
    ViraColorVariant,
    ViraEmphasis,
    ViraForm,
    ViraInput,
    ViraSize,
    viraThemeByKeys,
} from 'vira';
import {
    BotState,
    type BotInfo,
    type BotModelSettings,
    type BotQuestion,
    type BotRepo,
    type BotRun,
    type BotSettings,
} from '../../bots-api.js';
import {botEfforts, botProviders, buildEfforts, buildProviders} from '../../util/bot-ai-build.js';
import {findMissingBotArgs, setBotArgValue} from '../../util/bot-args.js';
import {dedupeSpendLimitReports} from '../../util/bot-reports.js';
import {
    findEndOfDayTimestamp,
    isSpendLimitBypassed,
    readMaxSpendPerDayUsd,
} from '../../util/bot-spend-limit.js';
import {botsClient} from '../../util/bots-client.js';
import {createBusyAction} from '../../util/busy-action.js';
import {createBotArgFields} from './bot-settings-fields.js';
import {botStateTags, renderTag, runStatusTags} from './bots-display.js';
import {botsSettingsSection} from './bots-settings-section.js';
import {botViewStyles} from './bots-styles.js';
import {VirBotsTimeUntil} from './vir-bots-time-until.element.js';

const settingsIcon = createSizedIcon(LucideSettingsIcon, 16);

/**
 * A run with nothing to show beyond its status. Consecutive ones with the same status collapse into
 * one row.
 */
function isQuietRun(run: Readonly<BotRun>) {
    return !run.error && !run.reports.length && !run.startedThreadIds.length;
}

function* groupRuns(runs: ReadonlyArray<Readonly<BotRun>>) {
    let firstRun: Readonly<BotRun> | undefined;
    let count = 0;
    for (const run of runs) {
        if (firstRun?.status === run.status && isQuietRun(firstRun) && isQuietRun(run)) {
            count++;
            continue;
        }
        if (firstRun) {
            yield {
                run: firstRun,
                count,
            };
        }
        firstRun = run;
        count = 1;
    }
    if (firstRun) {
        yield {
            run: firstRun,
            count,
        };
    }
}

/** One bot's Bot tab: its controls, model and auth, questions, and run history. */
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
            draftArgs: {} satisfies BotSettings['argValues'] as NonNullable<
                BotSettings['argValues']
            >,
            runs: [] as ReadonlyArray<Readonly<BotRun>>,
            /** What the user typed as each question's answer, by question id. */
            answers: {} as Readonly<Record<string, string>>,
            error: undefined as string | undefined,
            isBusy: false,
            stopReadingRuns: undefined as (() => void) | undefined,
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
        .spend-limit,
        .run {
            display: flex;
            flex-direction: column;
            gap: 6px;
        }

        .question,
        .spend-limit {
            padding: 8px;
            border-radius: 4px;
            background-color: ${viraThemeByKeys.yellow['behind-fg']['small-body'].background.value};
        }

        .ai {
            display: flex;
            align-items: center;
            flex-wrap: wrap;
            gap: 2px;

            & ${ViraButton} {
                ${ViraButton.cssVars['vira-button-border-radius'].name}: 50%;
            }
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
        const subscription: {
            active:
                | {
                      revision: number;
                      appliedRevision: number;
                  }
                | undefined;
        } = {
            active: {
                revision: 0,
                appliedRevision: 0,
            },
        };
        async function loadRuns() {
            const active = subscription.active;
            if (!active) {
                return;
            }
            const revision = ++active.revision;
            const result = await botsClient
                .call('readRuns', {
                    botId: host.instanceInputs.bot.botId,
                })
                .catch((error: unknown) => {
                    return {
                        error: extractErrorMessage(error),
                    };
                });
            if (subscription.active === active && revision > active.appliedRevision) {
                active.appliedRevision = revision;
                updateState(result);
            }
        }

        const removeChanges = botsClient.listen('runsChanged', async ({botId}) => {
            if (botId === host.instanceInputs.bot.botId) {
                await loadRuns();
            }
        });
        const removeReconnect = botsClient.listenToReconnect(loadRuns);
        updateState({
            stopReadingRuns() {
                subscription.active = undefined;
                removeReconnect();
                void removeChanges();
            },
        });
        void loadRuns();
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
        state.stopReadingRuns?.();
    },
    render({inputs, state, updateState, host}) {
        const act = createBusyAction({
            host,
            updateState,
        });

        const missingArgs = findMissingBotArgs({
            args: inputs.bot.args,
            argValues: inputs.bot.settings.argValues,
        });
        const argValues = {
            ...inputs.bot.settings.argValues,
            ...pickObjectKeys(state.draftArgs, missingArgs),
        };
        const isSaveDisabled =
            state.isBusy ||
            !!findMissingBotArgs({
                args: inputs.bot.args,
                argValues,
            }).length;
        const isRunDisabled =
            state.isBusy ||
            !!inputs.bot.loadError ||
            inputs.bot.state === BotState.Running ||
            !!missingArgs.length;

        const maxSpendPerDayUsd = readMaxSpendPerDayUsd({
            overrides: inputs.bot.settings.limits,
            defaults: inputs.bot.defaultLimits,
        });
        const spendLimitBypassUntil = inputs.bot.settings.spendLimitBypassUntil ?? undefined;
        const isSpendBypassActive =
            maxSpendPerDayUsd != undefined &&
            isSpendLimitBypassed({
                bypassUntil: spendLimitBypassUntil,
                now: Date.now(),
            });

        function formatTimestamp(timestamp: number) {
            return formatLocalTime(timestamp, {
                month: 'short',
                day: 'numeric',
                hour: 'numeric',
                minute: '2-digit',
                hourCycle: inputs.context.hourCycle,
            });
        }

        async function saveSettings(change: Readonly<Partial<BotSettings>>) {
            await act(async () => {
                await botsClient.call('updateBotSettings', {
                    botId: host.instanceInputs.bot.botId,
                    settings: {
                        ...host.instanceInputs.bot.settings,
                        ...change,
                    },
                    env: undefined,
                });
                if (change.argValues) {
                    updateState({
                        draftArgs: {},
                    });
                }
            });
        }

        async function saveModelSettings(
            modelName: string,
            change: Readonly<Partial<BotModelSettings>>,
        ) {
            const models = host.instanceInputs.bot.settings.models;
            await saveSettings({
                models: {
                    ...models,
                    [modelName]: {
                        ...models?.[modelName],
                        ...change,
                    },
                },
            });
        }

        function renderModel(model: Readonly<BotInfo['models'][number]>) {
            const modelSettings = inputs.bot.settings.models?.[model.name];
            /** The bot's own model when its settings don't override it. */
            const ai = mergeBotAi(model.ai, modelSettings?.ai || undefined);
            const provider = buildProviders[ai.provider];
            const authCandidateIds = mapEnumToObject(AiProvider, (candidateProvider) => {
                return listAuthMethodCandidates({
                    defaults: readAuthDefaults(
                        (
                            inputs.context.folderData.value.live ||
                            inputs.context.folderData.value.snapshot
                        )?.settings,
                    ),
                    folder: inputs.repo.repoPath,
                    provider: candidateProvider,
                    threadAuthMethodId: modelSettings?.authMethodId || undefined,
                    origin: ThreadOrigin.Bot,
                });
            });
            return html`
                ${inputs.bot.models.length > 1
                    ? html`
                          <span class="faint">${model.label || model.name}</span>
                      `
                    : nothing}
                <${VirAiChatModelPicker.assign({
                    provider,
                    customProviderId: undefined,
                    model: ai.model,
                    effort: ai.effort ? buildEfforts[ai.effort] : undefined,
                    speedTier: modelSettings?.speedTier || undefined,
                    isUltracodeEnabled: !!modelSettings?.isUltracodeEnabled,
                    authCandidateIds,
                    authScope: AuthScope.Bots,
                    checksSpeedTier: true,
                    threadId: inputs.bot.aiThreadIds[0] satisfies string | undefined as
                        | ChatThreadId
                        | undefined,
                    isDisabled: state.isBusy,
                })}
                    ${listen(VirAiChatModelPicker.events.modelChange, async (event) => {
                        await saveModelSettings(model.name, {
                            ai: {
                                provider: botProviders[event.detail.provider],
                                model: event.detail.model,
                                effort: event.detail.effort
                                    ? botEfforts[event.detail.effort]
                                    : undefined,
                            },
                            speedTier: event.detail.speedTier,
                            isUltracodeEnabled: event.detail.isUltracodeEnabled,
                        });
                    })}
                ></${VirAiChatModelPicker}>
                ${modelSettings?.ai
                    ? html`
                          <${ViraButton.assign({
                              icon: LucideRotateCcwIcon,
                              buttonSize: ViraSize.Small,
                              buttonEmphasis: ViraEmphasis.Subtle,
                              color: ViraColorVariant.Neutral,
                              isDisabled: state.isBusy,
                          })}
                              ${tooltip("Use the bot's own model")}
                              ${listen('click', async () => {
                                  if (host.instanceState.isBusy) {
                                      return;
                                  }
                                  await saveModelSettings(model.name, {
                                      ai: undefined,
                                      speedTier: undefined,
                                      isUltracodeEnabled: false,
                                  });
                              })}
                          ></${ViraButton}>
                      `
                    : nothing}
                <${VirAiChatAuthPicker.assign({
                    provider,
                    customProviderId: undefined,
                    candidateIds: authCandidateIds[provider],
                    authScope: AuthScope.Bots,
                    isDisabled: state.isBusy,
                    showsPlanUsage: true,
                    hourCycle: inputs.context.hourCycle,
                    unsetLabel: 'Use default',
                })}
                    ${listen(VirAiChatAuthPicker.events.authMethodChange, async (event) => {
                        await saveModelSettings(model.name, {
                            authMethodId: event.detail,
                        });
                    })}
                    ${listen(VirAiChatAuthPicker.events.authMethodUnset, async () => {
                        await saveModelSettings(model.name, {
                            authMethodId: undefined,
                        });
                    })}
                ></${VirAiChatAuthPicker}>
            `;
        }

        const settingsButton = html`
            <${ViraButton.assign({
                icon: settingsIcon,
                buttonEmphasis: ViraEmphasis.Subtle,
                color: ViraColorVariant.Neutral,
            })}
                ${tooltip('Settings')}
                ${listen('click', () => {
                    inputs.context.openSettings(
                        createSettingsTarget({
                            section: botsSettingsSection,
                            details: {
                                botId: inputs.bot.botId,
                            },
                        }),
                    );
                })}
            ></${ViraButton}>
        `;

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
                                await saveSettings({
                                    isEnabled: event.detail,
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
                ${missingArgs.length
                    ? html`
                          <h3>Required arguments</h3>
                          <${ViraForm.assign({
                              fields: pickObjectKeys(
                                  createBotArgFields({
                                      bot: inputs.bot,
                                      argValues,
                                  }),
                                  missingArgs,
                              ),
                              isDisabled: state.isBusy,
                          })}
                              ${listen(ViraForm.events.valueChange, (event) => {
                                  updateState({
                                      draftArgs: setBotArgValue({
                                          argValues: host.instanceState.draftArgs,
                                          name: event.detail.key,
                                          value: event.detail.value,
                                      }),
                                  });
                              })}
                          ></${ViraForm}>
                      `
                    : nothing}
                <div class="actions">
                    ${missingArgs.length
                        ? html`
                              <${ViraButton.assign({
                                  text: 'Save arguments',
                                  buttonSize: ViraSize.Small,
                                  isDisabled: isSaveDisabled,
                              })}
                                  ${listen('click', async () => {
                                      if (isSaveDisabled) {
                                          return;
                                      }
                                      await saveSettings({
                                          argValues,
                                      });
                                  })}
                              ></${ViraButton}>
                          `
                        : nothing}
                    <${ViraButton.assign({
                        text: 'Run now',
                        buttonSize: ViraSize.Small,
                        isDisabled: isRunDisabled,
                    })}
                        ${listen('click', async () => {
                            if (isRunDisabled) {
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
                ${inputs.bot.models.length
                    ? inputs.bot.models.map((model, index) => {
                          return html`
                              <div class="ai">
                                  ${renderModel(model)} ${index ? nothing : settingsButton}
                              </div>
                          `;
                      })
                    : html`
                          <div class="ai">${settingsButton}</div>
                      `}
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
                ${isSpendBypassActive && spendLimitBypassUntil != undefined
                    ? html`
                          <div class="spend-limit">
                              <div>
                                  Daily spend limit bypassed until
                                  ${formatTimestamp(spendLimitBypassUntil)}.
                              </div>
                              <div class="actions">
                                  <${ViraButton.assign({
                                      text: 'Restore spend limit',
                                      buttonSize: ViraSize.Small,
                                      buttonEmphasis: ViraEmphasis.Subtle,
                                      isDisabled: state.isBusy,
                                  })}
                                      ${listen('click', async () => {
                                          if (host.instanceState.isBusy) {
                                              return;
                                          }
                                          await saveSettings({
                                              spendLimitBypassUntil: undefined,
                                          });
                                      })}
                                  ></${ViraButton}>
                              </div>
                          </div>
                      `
                    : inputs.bot.spendBreach
                      ? html`
                            <div class="spend-limit">
                                <div>${inputs.bot.spendBreach}</div>
                                <div class="actions">
                                    <${ViraButton.assign({
                                        text: 'Bypass spend limit for today',
                                        buttonSize: ViraSize.Small,
                                        isDisabled: state.isBusy,
                                    })}
                                        ${listen('click', async () => {
                                            if (host.instanceState.isBusy) {
                                                return;
                                            }
                                            await saveSettings({
                                                spendLimitBypassUntil: findEndOfDayTimestamp(),
                                            });
                                        })}
                                    ></${ViraButton}>
                                </div>
                            </div>
                        `
                      : nothing}
                <h3>Runs</h3>
                <div class="runs">
                    ${state.runs.length
                        ? Array.from(groupRuns(state.runs), ({run, count}) => {
                              return html`
                                  <div class="run">
                                      <div class="header">
                                          ${renderTag(runStatusTags[run.status])}
                                          ${count > 1
                                              ? html`
                                                    <span>×${count}</span>
                                                `
                                              : nothing}
                                          <span class="faint">
                                              ${formatTimestamp(run.startedAt)}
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
                                                    ${
                                                        /** Cleans up runs stored with every repeat. */
                                                        dedupeSpendLimitReports(run.reports).map(
                                                            (line) => {
                                                                return html`
                                                                    <li>${line}</li>
                                                                `;
                                                            },
                                                        )
                                                    }
                                                </ul>
                                            `
                                          : nothing}
                                      ${run.startedThreadIds.length
                                          ? html`
                                                <div class="faint">
                                                    Started ${run.startedThreadIds.length} sidebar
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
