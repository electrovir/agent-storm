import {
    httpsSetupApi,
    httpsSetupCertVirEndpoint,
    httpsSetupEndpoint,
    httpsSetupFinishEndpoint,
    httpsSetupLeafEndpoint,
    httpsSetupRootEndpoint,
    type HttpsSetupStatus,
    RootTrust,
} from '@agent-storm/common';
import {applyThemeMode, defineAppElement} from '@agent-storm/core/frontend';
import {check, waitUntil} from '@augment-vir/assert';
import {extractErrorMessage} from '@augment-vir/common';
import {HttpMethod, RestVirClient} from '@rest-vir/api';
import {css, html, type HtmlInterpolation, listen, nothing} from 'element-vir';
import {
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraInput,
    ViraInputType,
    viraThemeByKeys,
    ViraThemeClient,
} from 'vira';

const setupClient = new RestVirClient(httpsSetupApi, globalThis.location.origin);

/** The page Agent Storm serves in place of the app until it can serve the app over HTTPS. */
export const VirHttpsSetup = defineAppElement()({
    tagName: 'vir-https-setup',
    state() {
        return {
            themeClient: new ViraThemeClient({
                applyTheme: applyThemeMode,
            }),
            status: undefined as HttpsSetupStatus | undefined,
            password: '',
            passwordConfirmation: '',
            /** Undefined until the user edits it, so it follows the server's suggestion until then. */
            hostsText: undefined as string | undefined,
            isBusy: false,
            isSwitching: false,
            error: '',
            copiedCommand: '',
        };
    },
    styles: css`
        :host {
            position: fixed;
            inset: 0;
            display: flex;
            justify-content: center;
            overflow-y: auto;
            padding: 32px 16px;
            box-sizing: border-box;
            color: ${viraThemeByKeys.grey.foreground.body.foreground.value};
            font-family: sans-serif;
        }

        .page {
            display: flex;
            flex-direction: column;
            gap: 24px;
            width: min(680px, 100%);
        }

        h1,
        h2,
        p {
            margin: 0;
        }

        .step {
            display: flex;
            flex-direction: column;
            gap: 12px;

            &.done h2::after {
                content: ' ✓';
                color: ${viraThemeByKeys.green.foreground.body.foreground.value};
            }
        }

        .muted {
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .error {
            color: ${viraThemeByKeys.red.foreground.body.foreground.value};
        }

        .row {
            display: flex;
            flex-wrap: wrap;
            gap: 8px;
            align-items: center;

            & ${ViraInput} {
                flex-grow: 1;
            }
        }

        code {
            word-break: break-all;
        }

        pre {
            margin: 0;
            padding: 8px;
            white-space: pre-wrap;
            word-break: break-all;
            border: 1px solid ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
            border-radius: 4px;
        }

        ul {
            margin: 0;
            padding-left: 20px;
        }
    `,
    init({updateState}) {
        async function loadStatus() {
            const result = await setupClient
                .fetch(httpsSetupEndpoint)
                [HttpMethod.Get]()
                .catch(() => undefined);
            updateState({
                status: result?.Ok?.responseData,
                error: result?.Ok
                    ? ''
                    : 'Agent Storm did not answer. Reload this page to try again.',
            });
        }
        void loadStatus();
    },
    render({state, updateState}) {
        const status = state.status;
        if (!status) {
            return html`
                <div class="page">
                    <p class=${state.error ? 'error' : 'muted'}>${state.error || 'Loading…'}</p>
                </div>
            `;
        }
        const hostsText = check.isDefined(state.hostsText)
            ? state.hostsText
            : (status.leafHosts.length ? status.leafHosts : status.suggestedHosts).join(' ');

        async function runStep(
            step: () => Promise<
                Readonly<{
                    Ok?: Readonly<{responseData: HttpsSetupStatus}> | undefined;
                }>
            >,
        ) {
            updateState({
                isBusy: true,
                error: '',
            });
            try {
                const result = await step();
                updateState({
                    status: result.Ok?.responseData || status,
                    error:
                        result.Ok?.responseData.errorMessage || 'Agent Storm rejected the request.',
                });
                return !!result.Ok && !result.Ok.responseData.errorMessage;
            } catch (error) {
                updateState({
                    error: extractErrorMessage(error),
                });
                return false;
            } finally {
                updateState({
                    isBusy: false,
                });
            }
        }

        function renderCommand(command: string) {
            return html`
                <pre><code>${command}</code></pre>
                <div class="row">
                    <${ViraButton.assign({
                        text: state.copiedCommand === command ? 'Copied' : 'Copy command',
                        buttonEmphasis: ViraEmphasis.Subtle,
                    })}
                        ${listen('click', async () => {
                            await navigator.clipboard.writeText(command);
                            updateState({
                                copiedCommand: command,
                            });
                        })}
                    ></${ViraButton}>
                </div>
            `;
        }

        function renderButton({
            text,
            isDisabled,
            onClick,
        }: Readonly<{
            text: string;
            isDisabled?: boolean | undefined;
            onClick: () => Promise<unknown>;
        }>) {
            const isButtonDisabled = state.isBusy || state.isSwitching || isDisabled;
            return html`
                <div class="row">
                    <${ViraButton.assign({
                        text,
                        color: ViraColorVariant.Brand,
                        isDisabled: isButtonDisabled,
                    })}
                        ${listen('click', async () => {
                            if (!isButtonDisabled) {
                                await onClick();
                            }
                        })}
                    ></${ViraButton}>
                </div>
            `;
        }

        function renderPasswordInput({
            value,
            placeholder,
            onChange,
        }: Readonly<{
            value: string;
            placeholder: string;
            onChange: (value: string) => void;
        }>) {
            return html`
                <div class="row">
                    <${ViraInput.assign({
                        value,
                        placeholder,
                        type: ViraInputType.Password,
                    })}
                        ${listen(ViraInput.events.valueChange, (event) => {
                            onChange(event.detail);
                        })}
                    ></${ViraInput}>
                </div>
            `;
        }

        function downloadRootCertificate() {
            const link = document.createElement('a');
            link.href = URL.createObjectURL(
                new Blob(
                    [
                        status?.rootCertificatePem || '',
                    ],
                    {
                        type: 'application/x-x509-ca-cert',
                    },
                ),
            );
            link.download = 'agent-storm-root.crt';
            link.click();
            URL.revokeObjectURL(link.href);
        }

        async function switchToHttps() {
            if (
                !(await runStep(() => {
                    return setupClient.fetch(httpsSetupFinishEndpoint)[HttpMethod.Post]();
                }))
            ) {
                return;
            }
            updateState({
                isSwitching: true,
            });
            const httpsUrl = `https://${globalThis.location.host}/`;
            /**
             * An untrusted certificate never answers, so this gives up eventually and lets the
             * browser explain why.
             */
            await waitUntil
                .isTrue(
                    async () => {
                        return await fetch(httpsUrl, {
                            mode: 'no-cors',
                            cache: 'no-store',
                        }).then(
                            () => true,
                            () => false,
                        );
                    },
                    {
                        interval: {
                            seconds: 1,
                        },
                        timeout: {
                            minutes: 1,
                        },
                    },
                )
                .catch(() => undefined);
            globalThis.location.replace(httpsUrl);
        }

        const hasRoot = !!status.rootCertificatePem;
        const rootTrustTexts: Readonly<Record<RootTrust, string>> = {
            [RootTrust.Trusted]: 'This computer trusts the root certificate.',
            [RootTrust.Untrusted]: 'This computer does not trust the root certificate yet.',
            [RootTrust.Unknown]:
                'Agent Storm cannot check whether this computer trusts the root certificate.',
        };

        const steps: ReadonlyArray<
            Readonly<{
                title: string;
                isDone: boolean;
                render(): HtmlInterpolation;
            }>
        > = [
            {
                title: 'Install cert-vir',
                isDone: status.isCertVirInstalled,
                render() {
                    return html`
                        <p>
                            cert-vir creates the certificates. Installing it globally also lets you
                            run its trust command yourself. To install it in a terminal instead:
                        </p>
                        ${renderCommand('npm install --global cert-vir')}
                        ${renderButton({
                            text: status.isCertVirInstalled
                                ? 'Reinstall cert-vir'
                                : 'Install cert-vir',
                            async onClick() {
                                await runStep(() => {
                                    return setupClient
                                        .fetch(httpsSetupCertVirEndpoint)
                                        [HttpMethod.Post]();
                                });
                            },
                        })}
                    `;
                },
            },
            {
                title: 'Create the root certificate',
                isDone: hasRoot,
                render() {
                    if (hasRoot) {
                        return html`
                            <p class="muted">
                                At
                                <code>${status.rootCertificatePath}</code>
                                .
                            </p>
                        `;
                    }
                    const isMismatched =
                        !!state.passwordConfirmation &&
                        state.password !== state.passwordConfirmation;
                    return html`
                        <p>
                            The root certificate signs Agent Storm's certificate. Every device that
                            trusts it accepts any certificate it signs. Its key is encrypted with
                            this password, which needs at least 12 characters and which you need
                            again to create or renew a certificate.
                        </p>
                        ${renderPasswordInput({
                            value: state.password,
                            placeholder: 'Password',
                            onChange(password) {
                                updateState({
                                    password,
                                });
                            },
                        })}
                        ${renderPasswordInput({
                            value: state.passwordConfirmation,
                            placeholder: 'Password again',
                            onChange(passwordConfirmation) {
                                updateState({
                                    passwordConfirmation,
                                });
                            },
                        })}
                        ${isMismatched
                            ? html`
                                  <p class="error">The passwords do not match.</p>
                              `
                            : nothing}
                        ${renderButton({
                            text: 'Create root certificate',
                            isDisabled:
                                !status.isCertVirInstalled ||
                                state.password.length < 12 ||
                                state.password !== state.passwordConfirmation,
                            async onClick() {
                                await runStep(() => {
                                    return setupClient
                                        .fetch(httpsSetupRootEndpoint)
                                        [HttpMethod.Post]({
                                            requestData: {
                                                password: state.password,
                                            },
                                        });
                                });
                            },
                        })}
                    `;
                },
            },
            {
                title: "Create Agent Storm's certificate",
                isDone: status.hasLeafCertificate,
                render() {
                    return html`
                        <p>
                            List every name and IP address you open Agent Storm at, separated by
                            spaces. A browser rejects any address left out.
                        </p>
                        <div class="row">
                            <${ViraInput.assign({
                                value: hostsText,
                                placeholder: 'localhost 127.0.0.1',
                            })}
                                ${listen(ViraInput.events.valueChange, (event) => {
                                    updateState({
                                        hostsText: event.detail,
                                    });
                                })}
                            ></${ViraInput}>
                        </div>
                        ${hasRoot
                            ? renderPasswordInput({
                                  value: state.password,
                                  placeholder: "Root certificate's password",
                                  onChange(password) {
                                      updateState({
                                          password,
                                      });
                                  },
                              })
                            : nothing}
                        ${renderButton({
                            text: status.hasLeafCertificate
                                ? 'Renew certificate'
                                : 'Create certificate',
                            isDisabled: !hasRoot || !state.password || !hostsText.trim(),
                            async onClick() {
                                await runStep(() => {
                                    return setupClient
                                        .fetch(httpsSetupLeafEndpoint)
                                        [HttpMethod.Post]({
                                            requestData: {
                                                password: state.password,
                                                hosts: hostsText.split(/[\s,]+/).filter(Boolean),
                                            },
                                        });
                                });
                            },
                        })}
                    `;
                },
            },
            {
                title: 'Trust the root certificate',
                isDone: status.rootTrust === RootTrust.Trusted,
                render() {
                    if (!hasRoot) {
                        return html`
                            <p class="muted">Create the root certificate first.</p>
                        `;
                    }
                    return html`
                        <p>
                            Trusting a certificate needs administrator access, which Agent Storm
                            never uses. Run this in a terminal on this computer:
                        </p>
                        ${renderCommand(status.trustCommand)}
                        <p class="muted">${rootTrustTexts[status.rootTrust]}</p>
                        ${renderButton({
                            text: 'Check again',
                            async onClick() {
                                await runStep(() => {
                                    return setupClient.fetch(httpsSetupEndpoint)[HttpMethod.Get]();
                                });
                            },
                        })}
                        <p>
                            Every other device you open Agent Storm on must trust it too. Download
                            it, then send it to the device, such as by AirDrop or email:
                        </p>
                        <div class="row">
                            <${ViraButton.assign({
                                text: 'Download root certificate',
                                buttonEmphasis: ViraEmphasis.Subtle,
                            })}
                                ${listen('click', downloadRootCertificate)}
                            ></${ViraButton}>
                        </div>
                        <ul>
                            <li>
                                iPhone and iPad: open the file, then install the profile in Settings
                                → General → VPN & Device Management. Then turn on full trust for it
                                in Settings → General → About → Certificate Trust Settings.
                            </li>
                            <li>
                                Android: Settings → Security → Encryption & credentials → Install a
                                certificate → CA certificate.
                            </li>
                            <li>
                                Firefox keeps its own list: Settings → Privacy & Security →
                                Certificates → View Certificates → Authorities → Import.
                            </li>
                        </ul>
                    `;
                },
            },
            {
                title: 'Switch to HTTPS',
                isDone: false,
                render() {
                    return html`
                        <p>
                            Agent Storm restarts on HTTPS at this same address and stops serving
                            plain HTTP. Then run
                            <code>npx agent-storm</code>
                            again to get a new setup code for signing in.
                        </p>
                        ${state.isSwitching
                            ? html`
                                  <p class="muted">Restarting on HTTPS…</p>
                              `
                            : renderButton({
                                  text: 'Switch to HTTPS',
                                  isDisabled: !status.hasLeafCertificate,
                                  onClick: switchToHttps,
                              })}
                    `;
                },
            },
        ];

        return html`
            <div class="page">
                <h1>Set up HTTPS</h1>
                <p>
                    Agent Storm only runs over HTTPS. Until it has a certificate, it serves only
                    this setup, and only to this computer.
                </p>
                ${status.certificateProblem
                    ? html`
                          <p class="muted">${status.certificateProblem}</p>
                      `
                    : nothing}
                ${state.error
                    ? html`
                          <p class="error">${state.error}</p>
                      `
                    : nothing}
                ${steps.map((step, index) => {
                    return html`
                        <section class="step ${step.isDone ? 'done' : ''}">
                            <h2>${index + 1}. ${step.title}</h2>
                            ${step.render()}
                        </section>
                    `;
                })}
            </div>
        `;
    },
});
