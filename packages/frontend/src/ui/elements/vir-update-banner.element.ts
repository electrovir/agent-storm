import {
    installUpdateEndpoint,
    switchUpdateEndpoint,
    updateCheckEndpoint,
    type UpdateStatus,
} from '@agent-storm/common';
import {
    defineAppElement,
    defineSetting,
    fetchApi,
    isAdminLoggedIn,
    ScreenSize,
    sidebarTooltipOptions,
} from '@agent-storm/core/frontend';
import {waitUntil} from '@augment-vir/assert';
import {extractErrorMessage, getOrSetFromMap} from '@augment-vir/common';
import {colorCss} from '@electrovir/color';
import {HttpMethod} from '@rest-vir/api';
import {css, guard, html, listen, nothing, type DirectiveOutput} from 'element-vir';
import {tooltip, viraThemeByKeys} from 'vira';

async function waitForUpdateStatus({
    isDone,
}: Readonly<{isDone: (status: Readonly<UpdateStatus>) => boolean}>) {
    return await waitUntil.isDefined(
        async () => {
            /** The server is briefly unreachable while the launcher switches versions. */
            const status = await fetchApi(updateCheckEndpoint, HttpMethod.Get).catch(
                () => undefined,
            );
            return status && isDone(status) ? status : undefined;
        },
        {
            interval: {
                seconds: 2,
            },
            timeout: {
                minutes: 15,
            },
        },
    );
}

/**
 * The failed version whose banner was dismissed. Every mounted banner subscribes, since each
 * activity's sidebar has its own.
 */
const dismissedFailedVersion = defineSetting<string | undefined>({
    key: 'agent-storm:dismissed-failed-update-version',
    defaultValue: undefined,
    parse(raw) {
        return raw || undefined;
    },
    serialize(value) {
        return value || undefined;
    },
});

/**
 * Offers the newest Agent Storm release when one is out, installing it and switching to it in
 * place. Renders nothing while up to date or while the update status is unknown.
 */
export const VirUpdateBanner = defineAppElement<{
    screenSize: ScreenSize;
    updateStatus: Readonly<UpdateStatus> | undefined;
}>()({
    tagName: 'vir-update-banner',
    state() {
        return {
            /**
             * The update status fetched right after the update finished installing. The folder
             * poll's update status can be minutes stale, so this shows the prepared update sooner.
             */
            preparedUpdateStatus: undefined as UpdateStatus | undefined,
            /** Set from clicking the banner until the page reloads into the new version. */
            isUpdating: false,
            error: undefined as string | undefined,
            /** A newer failed version still shows its banner. */
            dismissedFailedVersion: dismissedFailedVersion.read(),
            removeDismissedListener: undefined as (() => void) | undefined,
        };
    },
    init({updateState}) {
        updateState({
            removeDismissedListener: dismissedFailedVersion.subscribe((version) => {
                updateState({
                    dismissedFailedVersion: version,
                });
            }),
        });
    },
    cleanup({state}) {
        state.removeDismissedListener?.();
    },
    hostClasses: {
        'vir-update-banner-mobile'({inputs}) {
            return inputs.screenSize === ScreenSize.Mobile;
        },
    },
    styles({hostClasses}) {
        return css`
            :host {
                display: flex;
                flex-direction: column;
                flex-shrink: 0;
            }

            .update-banner {
                display: flex;
                flex-direction: column;
                align-items: center;
                gap: 4px;
                padding: 6px 5px;
                font-size: 11px;
                text-align: center;
                /**
                 * The vira palette has no orange. Yellow is its warning slot, which draws the eye
                 * without reading as an error.
                 */
                ${colorCss(viraThemeByKeys.yellow['behind-bg'].body)};
                border-top: 1px solid
                    ${viraThemeByKeys.yellow['behind-bg'].decoration.background.value};

                & ul {
                    margin: 0;
                    padding-left: 16px;
                    text-align: left;
                }
            }

            button.update-banner {
                border-width: 1px 0 0;
                font: inherit;
                font-size: 11px;
                cursor: pointer;

                &:disabled {
                    cursor: default;
                }
            }

            .failed-update-banner {
                position: relative;
                padding-inline: 20px;
            }

            .dismiss-button {
                position: absolute;
                top: 50%;
                right: 2px;
                transform: translateY(-50%);
                padding: 0 4px;
                border: none;
                background: none;
                color: inherit;
                font: inherit;
                font-size: 14px;
                line-height: 1;
                cursor: pointer;
            }

            .switch-button {
                font: inherit;
                cursor: pointer;

                &:disabled {
                    cursor: default;
                }
            }

            .error {
                padding: 6px 5px;
                font-size: 11px;
                overflow-wrap: anywhere;
                ${colorCss(viraThemeByKeys.red['behind-bg'].body)};
            }

            ${hostClasses['vir-update-banner-mobile'].selector} {
                & .update-banner,
                & .error {
                    font-size: 13px;
                    padding: 10px 16px;
                }
            }
        `;
    },
    render({inputs, state, updateState}) {
        const updateStatus = state.preparedUpdateStatus || inputs.updateStatus;
        const latestVersion = updateStatus?.latestVersion;
        if (!isAdminLoggedIn() || updateStatus?.isUpToDate !== false || !latestVersion) {
            return nothing;
        }

        /**
         * Switches to the prepared version and reloads the page into it once it's running. A
         * version that fails to start also reloads, which shows its failure in the banner.
         */
        async function switchUpdate() {
            updateState({
                isUpdating: true,
                error: undefined,
            });
            try {
                await fetchApi(switchUpdateEndpoint, HttpMethod.Post);
                await waitForUpdateStatus({
                    isDone(status) {
                        return (
                            status.currentVersion === latestVersion ||
                            status.failedVersion === latestVersion
                        );
                    },
                });
                globalThis.location.reload();
            } catch (error) {
                updateState({
                    isUpdating: false,
                    error: extractErrorMessage(error),
                });
            }
        }

        /**
         * Installs the latest version beside the running one, then switches to it unless the switch
         * would turn off plugins, which the banner lists first.
         */
        async function prepareUpdate() {
            updateState({
                isUpdating: true,
                error: undefined,
            });
            try {
                await fetchApi(installUpdateEndpoint, HttpMethod.Post);
                const preparedUpdateStatus = await waitForUpdateStatus({
                    isDone(status) {
                        return (
                            status.preparedVersion === latestVersion ||
                            status.failedVersion === latestVersion
                        );
                    },
                });
                if (
                    preparedUpdateStatus.preparedVersion === latestVersion &&
                    !preparedUpdateStatus.pluginsToTurnOff.length
                ) {
                    await switchUpdate();
                    return;
                }
                updateState({
                    isUpdating: false,
                    preparedUpdateStatus,
                });
            } catch (error) {
                updateState({
                    isUpdating: false,
                    error: extractErrorMessage(error),
                });
            }
        }

        const errorTemplate = state.error
            ? html`
                  <div class="error">${state.error}</div>
              `
            : nothing;

        if (!updateStatus.canInstall) {
            return html`
                <div
                    class="update-banner"
                    ${tooltip(
                        'Run `git pull` in your agent-storm checkout.',
                        sidebarTooltipOptions,
                    )}
                >
                    pull from github to update
                </div>
            `;
        } else if (updateStatus.failedVersion === latestVersion) {
            if (state.dismissedFailedVersion === latestVersion) {
                return nothing;
            }
            return html`
                <div
                    class="update-banner failed-update-banner"
                    ${tooltip(
                        'It failed to install or to start, so this version kept running.',
                        sidebarTooltipOptions,
                    )}
                >
                    update to ${latestVersion} failed
                    <button
                        class="dismiss-button"
                        title="Dismiss"
                        aria-label="Dismiss"
                        ${listen('click', () => {
                            dismissedFailedVersion.write(latestVersion);
                        })}
                    >
                        ×
                    </button>
                </div>
            `;
        } else if (updateStatus.preparedVersion === latestVersion) {
            return html`
                ${errorTemplate}
                <div class="update-banner">
                    <span>${latestVersion} is ready.</span>
                    ${updateStatus.pluginsToTurnOff.length
                        ? html`
                              <span>This version turns off these plugins:</span>
                              <ul>
                                  ${updateStatus.pluginsToTurnOff.map((plugin) => {
                                      return html`
                                          <li>
                                              ${plugin.name} works with core
                                              ${plugin.coreVersionRange}, and ${latestVersion} has
                                              core ${updateStatus.preparedCoreVersion}.
                                          </li>
                                      `;
                                  })}
                              </ul>
                          `
                        : nothing}
                    ${updateStatus.switchClosesTerminals
                        ? html`
                              <span>
                                  Switching restarts the terminal daemon, which closes every open
                                  terminal.
                              </span>
                          `
                        : nothing}
                    <button
                        class="switch-button"
                        ?disabled=${state.isUpdating}
                        ${listen('click', async () => {
                            if (state.isUpdating) {
                                return;
                            }
                            await switchUpdate();
                        })}
                    >
                        ${state.isUpdating ? `switching to ${latestVersion}…` : 'Switch now'}
                    </button>
                </div>
            `;
        } else {
            return html`
                ${errorTemplate}
                <button
                    class="update-banner"
                    ?disabled=${state.isUpdating}
                    ${listen('click', async () => {
                        if (state.isUpdating) {
                            return;
                        }
                        await prepareUpdate();
                    })}
                >
                    ${state.isUpdating
                        ? `updating to ${latestVersion}…`
                        : `update to ${latestVersion}`}
                </button>
            `;
        }
    },
});

const bannersWithoutStatus = new Map<ScreenSize, DirectiveOutput>();
const bannersByStatus = new WeakMap<Readonly<UpdateStatus>, typeof bannersWithoutStatus>();

export function renderUpdateBanner({
    screenSize,
    updateStatus,
}: Readonly<(typeof VirUpdateBanner)['InputsType']>) {
    const banners = updateStatus
        ? getOrSetFromMap(bannersByStatus, updateStatus, () => new Map())
        : bannersWithoutStatus;
    const cached = banners.get(screenSize);
    if (cached) {
        return cached;
    }
    const inputs = {
        screenSize,
        updateStatus,
    };
    const banner = guard(
        [
            screenSize,
            updateStatus,
        ],
        () => {
            return html`
                <${VirUpdateBanner.assign(inputs)}></${VirUpdateBanner}>
            `;
        },
    );
    banners.set(screenSize, banner);
    return banner;
}
