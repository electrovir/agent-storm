import {BotAiProvider, mergeBotAi} from '@agent-storm/bot/src/bot-ai.js';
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
import {AuthScope} from '@agent-storm/plugin-build/src/build-api.js';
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
    type BotQuestion,
    type BotRepo,
    type BotRun,
    type BotSettings,
} from '../../bots-api.js';
import {botEfforts, botProviders, buildEfforts, buildProviders} from '../../util/bot-ai-build.js';
import {findMissingBotArgs, setBotArgValue} from '../../util/bot-args.js';
import {dedupeSpendLimitReports} from '../../util/bot-reports.js';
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
        .run {
            display: flex;
            flex-direction: column;
            gap: 6px;
        }

        .question {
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

        /** The bot's own model when its settings don't override it. */
        const ai = mergeBotAi(
            inputs.bot.defaultAi || {
                provider: BotAiProvider.Claude,
                model: '',
                effort: undefined,
            },
            inputs.bot.settings.ai || undefined,
        );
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
                threadAuthMethodId: inputs.bot.settings.authMethodId || undefined,
                origin: ThreadOrigin.Bot,
            });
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
                <div class="ai">
                    <${VirAiChatModelPicker.assign({
                        provider,
                        customProviderId: undefined,
                        model: ai.model,
                        effort: ai.effort ? buildEfforts[ai.effort] : undefined,
                        speedTier: inputs.bot.settings.speedTier || undefined,
                        isUltracodeEnabled: !!inputs.bot.settings.isUltracodeEnabled,
                        authCandidateIds,
                        authScope: AuthScope.Bots,
                        checksSpeedTier: true,
                        threadId: inputs.bot.aiThreadIds[0],
                        isDisabled: state.isBusy,
                    })}
                        ${listen(VirAiChatModelPicker.events.modelChange, async (event) => {
                            await saveSettings({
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
                    ${inputs.bot.settings.ai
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
                                      await saveSettings({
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
                            await saveSettings({
                                authMethodId: event.detail,
                            });
                        })}
                        ${listen(VirAiChatAuthPicker.events.authMethodUnset, async () => {
                            await saveSettings({
                                authMethodId: undefined,
                            });
                        })}
                    ></${VirAiChatAuthPicker}>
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
