import {
    addRepoEndpoint,
    checkPathEndpoint,
    coreEventsApi,
    type GitHubLogin,
    githubLoginEndpoint,
    hasNotificationEdits,
    onboardingEndpoint,
    type OnboardingStatus,
    OnboardingStep,
    type Settings,
    settingsEndpoint,
    startAtLoginEndpoint,
} from '@agent-storm/common';
import {
    type AppContext,
    createPluginApiClient,
    defineAppElement,
    fetchApi,
} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {extractErrorMessage, wait} from '@augment-vir/common';
import {HttpMethod} from '@rest-vir/api';
import {css, html, type HtmlInterpolation, listen, nothing} from 'element-vir';
import {
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraInput,
    ViraLink,
    ViraModal,
    viraThemeByKeys,
} from 'vira';
import {createBatchedWriter} from '../../util/batched-writer.js';
import {VirSettingsNotifications} from './vir-settings-notifications.element.js';

/**
 * First-run setup, one screen per step. It opens on its own with the steps the server lists as
 * pending, so a step added later opens it with just that step for installs that finished the rest.
 */
export const VirOnboardingModal = defineAppElement<{
    context: AppContext;
}>()({
    tagName: 'vir-onboarding-modal',
    state() {
        return {
            status: undefined as OnboardingStatus | undefined,
            /**
             * The pending steps when setup opened. Finishing a step drops it from the server's
             * list, and the screens stay put.
             */
            steps: [] as string[],
            isOpen: false,
            stepIndex: 0,
            repoPaths: [] as ReadonlyArray<string>,
            folderPath: '',
            /** The running `gh auth login`, while the user enters its code. */
            githubLogin: undefined as GitHubLogin | undefined,
            isBusy: false,
            error: '',
            /** The notifications step's edits, ahead of the app's next settings poll. */
            settings: undefined as Settings | undefined,
            settingsWriter: undefined as
                | ReturnType<typeof createBatchedWriter<Settings>>
                | undefined,
            removeFinishedListener: undefined as (() => Promise<void>) | undefined,
        };
    },
    styles: css`
        .body {
            display: flex;
            flex-direction: column;
            gap: 16px;
            width: min(520px, calc(100vw - 48px));
            max-width: 100%;
            box-sizing: border-box;
            color: ${viraThemeByKeys.grey.foreground.body.foreground.value};

            &.wide {
                width: min(760px, calc(100vw - 48px));
            }
        }

        .step-count,
        .muted {
            font-size: 12px;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        h3 {
            margin: 0;
        }

        p {
            margin: 0;
        }

        .error {
            font-size: 12px;
            color: ${viraThemeByKeys.red.foreground.body.foreground.value};
        }

        .row {
            display: flex;
            align-items: center;
            gap: 8px;

            & ${ViraInput} {
                flex-grow: 1;
                min-width: 0;
            }
        }

        ul {
            display: flex;
            flex-direction: column;
            gap: 4px;
            margin: 0;
            padding-left: 20px;
            font-size: 13px;
            word-break: break-all;
        }

        .device-code {
            font-family: monospace;
            font-size: 24px;
            letter-spacing: 2px;
            user-select: all;
        }

        .footer {
            display: flex;
            align-items: center;
            gap: 8px;

            & .spacer {
                flex-grow: 1;
            }
        }
    `,
    init({inputs, state, updateState, host}) {
        const finishedSteps = new Set<string>();

        function applyFinishedSteps(status: Readonly<OnboardingStatus>) {
            return finishedSteps.size
                ? {
                      ...status,
                      pendingSteps: status.pendingSteps.filter((step) => !finishedSteps.has(step)),
                  }
                : status;
        }

        async function loadStatus() {
            try {
                const status = applyFinishedSteps(
                    await fetchApi(onboardingEndpoint, HttpMethod.Get),
                );
                updateState({
                    status,
                    steps: status.pendingSteps,
                    isOpen: !!status.pendingSteps.length,
                });
            } catch {
                /** Without its status, setup just doesn't open. Settings still offers each step. */
            }
        }
        void loadStatus();
        updateState({
            settingsWriter: createBatchedWriter<Settings>({
                delay: {
                    milliseconds: 400,
                },
                read() {
                    return fetchApi(settingsEndpoint, HttpMethod.Get);
                },
                async write(requestData) {
                    const saved = await fetchApi(settingsEndpoint, HttpMethod.Put, {
                        requestData,
                    });
                    /** The settings endpoint records this step before returning. */
                    if (hasNotificationEdits(saved)) {
                        finishedSteps.add(OnboardingStep.Notifications);
                    }
                    return saved;
                },
                async onSaved({saved, pending}) {
                    const currentStatus = host.instanceState.status;
                    const status =
                        !finishedSteps.has(OnboardingStep.Notifications) &&
                        (!currentStatus ||
                            currentStatus.pendingSteps.includes(OnboardingStep.Notifications))
                            ? await fetchApi(onboardingEndpoint, HttpMethod.Get)
                            : currentStatus;
                    updateState({
                        settings: pending.reduce((value: Settings, update) => update(value), saved),
                        status: status && applyFinishedSteps(status),
                    });
                    await inputs.context.folderData.refresh();
                },
                onError(error) {
                    updateState({
                        error: extractErrorMessage(error),
                    });
                },
            }),
            /** So setup closed in one window doesn't stay open, asking again, in the others. */
            removeFinishedListener: createPluginApiClient(coreEventsApi).listen(
                'onboardingFinished',
                async ({steps}) => {
                    if (state.status && !state.isOpen) {
                        return;
                    }
                    steps.forEach((step) => {
                        finishedSteps.add(step);
                    });
                    if (!state.isOpen) {
                        return;
                    } else if (state.steps.every((step) => finishedSteps.has(step))) {
                        updateState({
                            isOpen: false,
                        });
                        return;
                    }
                    try {
                        updateState({
                            status: applyFinishedSteps(
                                await fetchApi(onboardingEndpoint, HttpMethod.Get),
                            ),
                        });
                    } catch {
                        /** The steps finished elsewhere just keep their Skip until the next load. */
                    }
                },
            ),
        });
    },
    cleanup({state}) {
        void state.removeFinishedListener?.();
    },
    render({inputs, state, updateState, host}) {
        const status = state.status;
        if (!status) {
            return nothing;
        }

        async function runAction(action: () => Promise<OnboardingStatus | undefined>) {
            if (state.isBusy) {
                return;
            }
            updateState({
                isBusy: true,
                error: '',
            });
            try {
                const updatedStatus = await action();
                updateState({
                    isBusy: false,
                    ...(updatedStatus
                        ? {
                              status: updatedStatus,
                          }
                        : {}),
                });
            } catch (error) {
                updateState({
                    isBusy: false,
                    error: extractErrorMessage(error),
                });
            }
        }

        async function refreshStatus() {
            await runAction(async () => await fetchApi(onboardingEndpoint, HttpMethod.Get));
        }

        async function addFolder() {
            const input = state.folderPath.trim();
            if (!input) {
                return;
            }
            await runAction(async () => {
                const {exists, resolvedPath} = await fetchApi(checkPathEndpoint, HttpMethod.Post, {
                    requestData: {
                        path: input,
                    },
                });
                if (!exists) {
                    throw new Error(`There's no folder at ${resolvedPath}.`);
                }
                const added = await fetchApi(addRepoEndpoint, HttpMethod.Post, {
                    requestData: {
                        path: resolvedPath,
                    },
                });
                updateState({
                    repoPaths: added.repos.map((repo) => repo.path),
                    folderPath: '',
                });
                const [updatedStatus] = await Promise.all([
                    fetchApi(onboardingEndpoint, HttpMethod.Get),
                    inputs.context.folderData.refresh(),
                ]);
                return updatedStatus;
            });
        }

        /**
         * Polls the login until gh stops, then reads the status again, so a login that finished
         * while the server restarted still counts. A failed poll, such as during a restart, is
         * retried.
         */
        async function waitForGitHubLogin() {
            function isSetupOpen() {
                return host.isConnected && host.instanceState.isOpen;
            }

            while (isSetupOpen()) {
                await wait({
                    seconds: 2,
                });
                if (!isSetupOpen()) {
                    return;
                }
                const githubLogin = await fetchApi(githubLoginEndpoint, HttpMethod.Get).catch(
                    () => undefined,
                );
                if (!isSetupOpen()) {
                    return;
                } else if (
                    !githubLogin ||
                    (!githubLogin.isConnected && !githubLogin.errorMessage)
                ) {
                    continue;
                }
                const updatedStatus = await fetchApi(onboardingEndpoint, HttpMethod.Get).catch(
                    () => undefined,
                );
                if (isSetupOpen()) {
                    updateState({
                        githubLogin: undefined,
                        ...(updatedStatus
                            ? {
                                  status: updatedStatus,
                              }
                            : {}),
                        error: updatedStatus?.isGitHubConnected ? '' : githubLogin.errorMessage,
                    });
                }
                return;
            }
        }

        function renderActionButton({
            isDone,
            text,
            doneText,
            action,
        }: Readonly<{
            isDone: boolean;
            text: string;
            doneText: string;
            action: () => Promise<OnboardingStatus | undefined>;
        }>) {
            return isDone
                ? html`
                      <span class="muted">${doneText}</span>
                  `
                : html`
                      <div>
                          <${ViraButton.assign({
                              text,
                              color: ViraColorVariant.Brand,
                              isDisabled: state.isBusy,
                          })}
                              ${listen('click', async () => {
                                  await runAction(action);
                              })}
                          ></${ViraButton}>
                      </div>
                  `;
        }

        const coreSteps: Readonly<
            Record<
                OnboardingStep,
                Readonly<{
                    title: string;
                    render(isDone: boolean): HtmlInterpolation;
                }>
            >
        > = {
            [OnboardingStep.Folders]: {
                title: 'Add your repos',
                render() {
                    return html`
                        <p>
                            Add the git repos you work in. Each one gets its own terminals in the
                            sidebar, where you can add more later.
                        </p>
                        ${state.repoPaths.length
                            ? html`
                                  <ul>
                                      ${state.repoPaths.map((repoPath) => {
                                          return html`
                                              <li>${repoPath}</li>
                                          `;
                                      })}
                                  </ul>
                              `
                            : nothing}
                        <div class="row">
                            <${ViraInput.assign({
                                value: state.folderPath,
                                placeholder: '~/repos/my-project',
                            })}
                                ${listen(ViraInput.events.valueChange, (event) => {
                                    updateState({
                                        folderPath: event.detail,
                                    });
                                })}
                                ${listen('keydown', async (event) => {
                                    if (event.key === 'Enter') {
                                        await addFolder();
                                    }
                                })}
                            ></${ViraInput}>
                            <${ViraButton.assign({
                                text: 'Add',
                                color: ViraColorVariant.Brand,
                                isDisabled: state.isBusy || !state.folderPath.trim(),
                            })}
                                ${listen('click', addFolder)}
                            ></${ViraButton}>
                        </div>
                    `;
                },
            },
            [OnboardingStep.GitHub]: {
                title: 'Connect GitHub',
                render(isDone) {
                    return html`
                        <p>Agent Storm shows pull requests and reviews through the GitHub CLI.</p>
                        ${state.githubLogin && !isDone
                            ? html`
                                  <p>
                                      Open GitHub on any device and enter this code. Setup continues
                                      once GitHub approves it.
                                  </p>
                                  <span class="device-code">${state.githubLogin.userCode}</span>
                                  <div>
                                      <${ViraLink.assign({
                                          link: {
                                              url: state.githubLogin.verificationUrl,
                                              newTab: true,
                                          },
                                      })}>
                                          Open GitHub
                                      </${ViraLink}>
                                  </div>
                              `
                            : renderActionButton({
                                  isDone,
                                  text: 'Log in to GitHub',
                                  doneText: 'GitHub is connected.',
                                  async action() {
                                      const githubLogin = await fetchApi(
                                          githubLoginEndpoint,
                                          HttpMethod.Post,
                                      );
                                      if (githubLogin.errorMessage) {
                                          throw new Error(githubLogin.errorMessage);
                                      } else if (githubLogin.isConnected) {
                                          return await fetchApi(onboardingEndpoint, HttpMethod.Get);
                                      }
                                      updateState({
                                          githubLogin,
                                      });
                                      /** Not awaited, so the rest of setup stays usable meanwhile. */
                                      void waitForGitHubLogin();
                                      return undefined;
                                  },
                              })}
                    `;
                },
            },
            [OnboardingStep.StartAtLogin]: {
                title: 'Start at login',
                render(isDone) {
                    return html`
                        <p>
                            Start Agent Storm in the background when you log in, so it's already
                            running when you open it. You can turn this off in Settings.
                        </p>
                        ${renderActionButton({
                            isDone,
                            text: 'Turn on',
                            doneText: 'Agent Storm starts at login.',
                            async action() {
                                const loginStatus = await fetchApi(
                                    startAtLoginEndpoint,
                                    HttpMethod.Post,
                                    {
                                        requestData: {
                                            isEnabled: true,
                                        },
                                    },
                                );
                                const currentStatus = host.instanceState.status || status;
                                return {
                                    ...currentStatus,
                                    ...loginStatus,
                                    pendingSteps: loginStatus.isStartAtLoginEnabled
                                        ? currentStatus.pendingSteps.filter(
                                              (step) => step !== OnboardingStep.StartAtLogin,
                                          )
                                        : currentStatus.pendingSteps,
                                };
                            },
                        })}
                    `;
                },
            },
            [OnboardingStep.Notifications]: {
                title: 'Notifications',
                render() {
                    const settings =
                        state.settings || inputs.context.folderData.value.live?.settings;
                    return html`
                        <p>
                            Pick which notifications show and how. You can change these later in
                            Settings.
                        </p>
                        ${settings
                            ? html`
                                  <${VirSettingsNotifications.assign({
                                      settings,
                                      folderInfo: inputs.context.folderData.value.folderInfo,
                                      notificationTypes: inputs.context.notificationTypes,
                                      plugins: inputs.context.plugins.value.runningPlugins,
                                  })}
                                      ${listen(
                                          VirSettingsNotifications.events.settingsChange,
                                          (event) => {
                                              updateState({
                                                  settings: event.detail(settings),
                                              });
                                              state.settingsWriter?.add(event.detail);
                                          },
                                      )}
                                  ></${VirSettingsNotifications}>
                              `
                            : html`
                                  <span class="muted">Loading settings…</span>
                              `}
                    `;
                },
            },
        };

        /**
         * A plugin's step waits for its plugin's browser part to load, and is left for next time if
         * it never does. The server lists plugin steps after core's, so one showing up late doesn't
         * move the current screen.
         */
        const steps = state.steps.flatMap((stepId) => {
            if (check.isEnumValue(stepId, OnboardingStep)) {
                return [
                    {
                        id: stepId,
                        ...coreSteps[stepId],
                    },
                ];
            }
            const pluginStep = inputs.context.onboardingSteps.find((step) => step.id === stepId);
            return pluginStep
                ? [
                      {
                          id: stepId,
                          title: pluginStep.title,
                          render(isDone: boolean): HtmlInterpolation {
                              return html`
                                  ${isDone && !pluginStep.showsScreenWhenDone
                                      ? nothing
                                      : pluginStep.render({
                                            context: inputs.context,
                                            refreshStatus,
                                        })}
                                  ${isDone
                                      ? html`
                                            <span class="muted">${pluginStep.doneText}</span>
                                        `
                                      : nothing}
                              `;
                          },
                      },
                  ]
                : [];
        });
        const step = steps[state.stepIndex];
        if (!step) {
            return nothing;
        }
        const isLastStep = state.stepIndex >= steps.length - 1;
        /** Finishing a step drops it from the server's list, which turns its Skip into Next. */
        const isStepDone = !status.pendingSteps.includes(step.id);

        async function finish() {
            await runAction(async () => {
                await state.settingsWriter?.flush();
                await fetchApi(onboardingEndpoint, HttpMethod.Post, {
                    requestData: {
                        steps: steps.map((shownStep) => shownStep.id),
                    },
                });
                updateState({
                    isOpen: false,
                });
                return undefined;
            });
        }

        return html`
            <${ViraModal.assign({
                open: state.isOpen,
                modalTitle: 'Set up Agent Storm',
                blockLightDismissal: true,
            })}
                ${listen(ViraModal.events.modalClose, () => {
                    /**
                     * Vira also closes on its close button, Escape, browser Back, and a page restore. Only
                     * Skip and Done finish setup, so any other close opens it again on the next load.
                     */
                    updateState({
                        isOpen: false,
                    });
                })}
            >
                <div class="body ${step.id === OnboardingStep.Notifications ? 'wide' : ''}">
                    <span class="step-count">Step ${state.stepIndex + 1} of ${steps.length}</span>
                    <h3>${step.title}</h3>
                    ${step.render(isStepDone)}
                    ${state.error
                        ? html`
                              <span class="error">${state.error}</span>
                          `
                        : nothing}
                    <div class="footer">
                        ${state.stepIndex
                            ? nothing
                            : html`
                                  <${ViraButton.assign({
                                      text: 'Skip setup',
                                      color: ViraColorVariant.Neutral,
                                      buttonEmphasis: ViraEmphasis.Subtle,
                                      isDisabled: state.isBusy,
                                  })}
                                      ${listen('click', finish)}
                                  ></${ViraButton}>
                              `}
                        <span class="spacer"></span>
                        <${ViraButton.assign({
                            text: isStepDone ? (isLastStep ? 'Done' : 'Next') : 'Skip',
                            color: isStepDone ? ViraColorVariant.Brand : ViraColorVariant.Neutral,
                            isDisabled: state.isBusy,
                        })}
                            ${listen('click', async () => {
                                if (state.isBusy) {
                                    return;
                                }
                                if (isLastStep) {
                                    await finish();
                                } else {
                                    updateState({
                                        stepIndex: state.stepIndex + 1,
                                        error: '',
                                    });
                                }
                            })}
                        ></${ViraButton}>
                    </div>
                </div>
            </${ViraModal}>
        `;
    },
});
