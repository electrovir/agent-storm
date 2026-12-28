import {defineAppElement} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {extractErrorMessage, getObjectTypedKeys, wait} from '@augment-vir/common';
import {css, defineElementEvent, guard, html, listen, nothing} from 'element-vir';
import {
    createSizedIcon,
    LucideLogInIcon,
    LucidePlugIcon,
    LucidePlusIcon,
    LucideRotateCcwKeyIcon,
    LucideRotateCwIcon,
    LucideTrashIcon,
    tooltip,
    ViraButton,
    ViraCheckbox,
    ViraColorVariant,
    ViraEmphasis,
    ViraIcon,
    ViraInput,
    ViraLink,
    viraShadows,
    ViraSize,
    ViraTag,
    viraThemeByKeys,
    type ViraThemeColorName,
} from 'vira';
import {findMcpTargetKey, McpServerState, type McpServer, type McpTarget} from '../../build-api.js';
import {buildClient} from '../../util/build-client.js';
import {VirAiChatChipMenu, type ChipMenuControls} from './vir-ai-chat-chip-menu.element.js';

/** Unset where the row's checkbox already says it all. */
const mcpStateDisplays: Readonly<
    Record<
        McpServerState,
        | Readonly<{
              label: string;
              tagColor: ViraThemeColorName;
          }>
        | undefined
    >
> = {
    [McpServerState.Connected]: {
        label: 'Connected',
        tagColor: 'green',
    },
    [McpServerState.Pending]: {
        label: 'Connecting',
        tagColor: 'blue',
    },
    [McpServerState.Failed]: {
        label: 'Failed',
        tagColor: 'red',
    },
    [McpServerState.NeedsAuth]: {
        label: 'Needs sign-in',
        tagColor: 'yellow',
    },
    [McpServerState.Disabled]: undefined,
};

const mcpStatusTags = {
    normal: new Map<McpServerState, ReturnType<typeof html> | typeof nothing>(),
    busy: new Map<McpServerState, ReturnType<typeof html> | typeof nothing>(),
};

function renderStatusTag(serverState: McpServerState, isChanging: boolean) {
    const tags = isChanging ? mcpStatusTags.busy : mcpStatusTags.normal;
    const cached = tags.get(serverState);
    if (cached != undefined) {
        return cached;
    }
    const display = mcpStateDisplays[serverState];
    const label = isChanging ? 'Working…' : display?.label;
    const tag = label
        ? html`
              <${ViraTag.assign({
                  text: label,
                  size: ViraSize.Small,
                  color: display?.tagColor || 'grey',
              })}></${ViraTag}>
          `
        : nothing;
    tags.set(serverState, tag);
    return tag;
}

const mcpServersTitle = 'MCP servers';
const mcpMenuInputs = {
    menuTitle: mcpServersTitle,
    useInsideFocus: true,
};
const mcpPopoverMenu = VirAiChatChipMenu.assign({
    ...mcpMenuInputs,
    isMobile: false,
});
const mcpModalMenu = VirAiChatChipMenu.assign({
    ...mcpMenuInputs,
    isMobile: true,
});
const mountsWithPendingMenuSync = new WeakSet<AbortSignal>();

const emptyServerListSummary = {
    triggerLabel: mcpServersTitle,
    hasPendingServer: false,
};
const serverListSummaries = new WeakMap<
    ReadonlyArray<Readonly<McpServer>>,
    Readonly<typeof emptyServerListSummary>
>();
const signInChecksByServerList = new WeakMap<
    ReadonlyArray<Readonly<McpServer>>,
    Readonly<{serverName: string; isAwaiting: boolean}>
>();

function readServerListSummary(servers: ReadonlyArray<Readonly<McpServer>> | undefined) {
    if (!servers?.length) {
        return emptyServerListSummary;
    }
    const cached = serverListSummaries.get(servers);
    if (cached) {
        return cached;
    }
    let connectedCount = 0;
    let hasPendingServer = false;
    servers.forEach(({state}) => {
        if (state === McpServerState.Connected) {
            connectedCount++;
        } else {
            hasPendingServer ||= state === McpServerState.Pending;
        }
    });
    const summary = {
        triggerLabel:
            connectedCount < servers.length
                ? `${mcpServersTitle}: ${connectedCount} of ${servers.length} connected`
                : emptyServerListSummary.triggerLabel,
        hasPendingServer,
    };
    serverListSummaries.set(servers, summary);
    return summary;
}

const serverRowKeys = new WeakMap<Readonly<McpServer>, ReadonlyArray<keyof McpServer>>();

function areServerRowsEqual({
    previous,
    next,
}: Readonly<{
    previous: Readonly<McpServer>;
    next: Readonly<McpServer>;
}>) {
    if (previous === next) {
        return true;
    }
    const cachedKeys = serverRowKeys.get(previous);
    const previousKeys = cachedKeys || getObjectTypedKeys(previous);
    if (!cachedKeys) {
        serverRowKeys.set(previous, previousKeys);
    }
    const nextKeys = getObjectTypedKeys(next);
    if (previousKeys.length !== nextKeys.length) {
        return false;
    }
    let index = 0;
    for (const key of nextKeys) {
        /** A key in the same position skips the lookup, so a different key order still passes. */
        if (key !== previousKeys[index++] && !Object.hasOwn(previous, key)) {
            return false;
        }
        const previousValue = previous[key];
        const nextValue = next[key];
        if (!Object.is(previousValue, nextValue) && !check.deepEquals(previousValue, nextValue)) {
            return false;
        }
    }
    return true;
}

function reuseUnchangedServers({
    previous,
    next,
}: Readonly<{
    previous: ReadonlyArray<Readonly<McpServer>> | undefined;
    next: ReadonlyArray<Readonly<McpServer>>;
}>) {
    if (!previous || previous === next) {
        return next;
    }
    let updated: Readonly<McpServer>[] | undefined;
    next.forEach((server, index) => {
        const previousServer = previous[index];
        if (
            previousServer &&
            areServerRowsEqual({
                previous: previousServer,
                next: server,
            })
        ) {
            updated?.push(previousServer);
        } else {
            updated ||= previous.slice(0, index);
            updated.push(server);
        }
    });
    return updated || (previous.length === next.length ? previous : previous.slice(0, next.length));
}

const plugIconBinding = ViraIcon.assign({
    icon: createSizedIcon(LucidePlugIcon, 14),
});
const reconnectIcon = createSizedIcon(LucideRotateCwIcon, 14);
const signInIcon = createSizedIcon(LucideLogInIcon, 14);
const forcedSignInIcon = createSizedIcon(LucideRotateCcwKeyIcon, 14);
const addIcon = createSizedIcon(LucidePlusIcon, 14);
const removeIcon = createSizedIcon(LucideTrashIcon, 14);

/**
 * The composer chip that lists the MCP servers a thread's agent sees, or a new thread's would, with
 * a checkbox that turns each on or off, a button that connects it again, and one that signs in to a
 * server, even one whose saved sign-in still works. The user can also add a remote server that
 * Agent Storm signs in to for every chat. The chat opens it with `isOpen`, such as when the user
 * sends `/mcp`.
 */
export const VirAiChatMcp = defineAppElement<{
    target: McpTarget;
    isOpen: boolean;
    /** Opens the list in a modal instead of a popover. */
    isMobile: boolean;
}>()({
    tagName: 'vir-ai-chat-mcp',
    events: {
        openChange: defineElementEvent<boolean>(),
    },
    state() {
        return {
            wasOpen: false,
            /** Unset until the first list arrives. */
            servers: undefined as ReadonlyArray<Readonly<McpServer>> | undefined,
            error: '',
            /** The server whose change is in flight. Empty for none. */
            busyServerName: '',
            serverChangesStarted: 0,
            serverReadsStarted: 0,
            isPolling: false,
            mountController: new AbortController(),
            /** The sign-in the user started, until its server stops needing one. */
            signIn: undefined as
                | Readonly<{
                      targetKey: string;
                      serverName: string;
                      authUrl: string;
                      isCallbackExpected: boolean;
                  }>
                | undefined,
            /** The localhost address a sign-in page redirected to, as the user pasted it. */
            callbackUrl: '',
            isAddFormOpen: false,
            newServerName: '',
            newServerUrl: '',
            /** Opens and closes the menu, once it has started. */
            menuControls: undefined as ChipMenuControls | undefined,
        };
    },
    styles() {
        const textColor = viraThemeByKeys.grey.foreground.body.foreground.value;
        const mutedColor = viraThemeByKeys.grey.foreground['non-body'].foreground.value;
        const selectedBackground = viraThemeByKeys.grey['behind-fg']['small-body'].background.value;

        return css`
            :host {
                display: flex;
                flex-shrink: 0;
                font-size: 14px;
                color: ${textColor};
            }

            .chip {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                width: 28px;
                height: 28px;
                border-radius: 8px;
                font-weight: 500;
                white-space: nowrap;
                color: ${mutedColor};

                &:hover,
                &.open {
                    background-color: ${selectedBackground};
                    color: ${textColor};
                }
            }

            .popover {
                display: flex;
                flex-direction: column;
                gap: 8px;
                width: 340px;
                max-width: calc(100vw - 32px);
                min-height: 0;
                box-sizing: border-box;
                padding: 8px;
                border-radius: 8px;
                border: 1px solid ${viraThemeByKeys.grey.foreground.decoration.foreground.value};
                background-color: ${viraThemeByKeys.grey['behind-bg'].body.foreground.value};
                ${viraShadows.menuShadow}
            }

            .heading {
                font-size: 12px;
                font-weight: 500;
                color: ${mutedColor};
            }

            .servers {
                display: flex;
                flex-direction: column;
                gap: 8px;
                overflow-y: auto;
                min-height: 0;
            }

            .server {
                display: flex;
                align-items: flex-start;
                gap: 8px;

                & ${ViraCheckbox} {
                    flex-shrink: 0;
                }

                &.off .details {
                    opacity: 0.5;
                }
            }

            .details {
                display: flex;
                flex-direction: column;
                flex-grow: 1;
                gap: 2px;
                min-width: 0;
                font-size: 13px;
            }

            .name-row {
                display: flex;
                align-items: center;
                gap: 6px;
                min-width: 0;

                & .name {
                    overflow: hidden;
                    text-overflow: ellipsis;
                    white-space: nowrap;
                    font-weight: 500;
                }

                & ${ViraTag} {
                    flex-shrink: 0;
                }
            }

            .muted {
                color: ${mutedColor};
                font-size: 12px;
            }

            .sign-in {
                display: flex;
                flex-direction: column;
                gap: 4px;
                margin-top: 4px;
            }

            .add-button {
                align-self: center;
            }

            .add-form {
                display: flex;
                flex-direction: column;
                gap: 4px;

                & ${ViraInput} {
                    width: 100%;
                }
            }

            .add-buttons {
                display: flex;
                gap: 4px;
            }

            .callback-row {
                display: flex;
                align-items: center;
                gap: 4px;

                & ${ViraInput} {
                    flex-grow: 1;
                    min-width: 0;
                }
            }

            .error {
                color: ${viraThemeByKeys.red.foreground.body.foreground.value};
                font-size: 12px;
                overflow-wrap: anywhere;
            }
        `;
    },
    cleanup({state}) {
        state.mountController.abort();
    },
    render({inputs, state, updateState, dispatch, events}) {
        const target = inputs.target;
        const targetKey = findMcpTargetKey(target);
        /** The state proxy is reused on reconnect, so capture this mount's signal. */
        const mountSignal = state.mountController.signal;

        function isCurrentTarget() {
            return !mountSignal.aborted && findMcpTargetKey(inputs.target) === targetKey;
        }

        /** Whether the user started signing in to one of `servers` that still needs it. */
        function isAwaitingSignIn(servers: ReadonlyArray<Readonly<McpServer>>) {
            const signIn = state.signIn;
            if (!signIn || signIn.targetKey !== targetKey) {
                return false;
            }
            const cached = signInChecksByServerList.get(servers);
            if (cached?.serverName === signIn.serverName) {
                return cached.isAwaiting;
            }
            const isAwaiting = servers.some((server) => {
                return (
                    server.name === signIn.serverName &&
                    /**
                     * Claude Code marks a server it can't find in the folder's config, such as a
                     * plugin's, as failed instead of needing sign-in once its saved sign-in is
                     * forgotten.
                     */
                    (server.state === McpServerState.NeedsAuth ||
                        server.state === McpServerState.Failed)
                );
            });
            signInChecksByServerList.set(servers, {
                serverName: signIn.serverName,
                isAwaiting,
            });
            return isAwaiting;
        }

        async function showReply(
            call: () => Promise<
                Readonly<{
                    servers: McpServer[];
                    error: string;
                }>
            >,
            canShowReply = () => true,
        ) {
            try {
                const reply = await call();
                if (!isCurrentTarget() || !canShowReply()) {
                    return undefined;
                }
                const previousServers = state.servers;
                const servers = reuseUnchangedServers({
                    previous: previousServers,
                    next: reply.servers,
                });
                const shouldClearSignIn =
                    (state.signIn || state.callbackUrl) && !isAwaitingSignIn(servers);
                if (
                    servers !== previousServers ||
                    reply.error !== state.error ||
                    shouldClearSignIn
                ) {
                    updateState({
                        servers,
                        error: reply.error,
                        ...(shouldClearSignIn
                            ? {
                                  signIn: undefined,
                                  callbackUrl: '',
                              }
                            : {}),
                    });
                }
                return servers;
            } catch (error) {
                if (isCurrentTarget() && canShowReply()) {
                    updateState({
                        error: extractErrorMessage(error),
                    });
                }
                return undefined;
            }
        }

        async function readServers(isNewServerLoadEnabled: boolean) {
            const readNumber = state.serverReadsStarted + 1;
            const serverChangesStarted = state.serverChangesStarted;
            const startedDuringChange = !!state.busyServerName;
            updateState({
                serverReadsStarted: readNumber,
            });
            function canShowReply() {
                return (
                    !startedDuringChange &&
                    state.serverChangesStarted === serverChangesStarted &&
                    state.serverReadsStarted === readNumber
                );
            }
            const servers = await showReply(() => {
                return buildClient.call('listMcpServers', {
                    target,
                    isNewServerLoadEnabled,
                });
            }, canShowReply);
            return canShowReply() ? servers : state.servers;
        }

        /**
         * A running session connects its servers, and finishes a sign-in, in the background, so
         * they're read until done.
         */
        async function pollWhilePending(servers: ReadonlyArray<Readonly<McpServer>> | undefined) {
            let pendingServers = servers;
            while (
                isCurrentTarget() &&
                !state.isPolling &&
                pendingServers &&
                (readServerListSummary(pendingServers).hasPendingServer ||
                    isAwaitingSignIn(pendingServers))
            ) {
                updateState({
                    isPolling: true,
                });
                await wait({
                    seconds: 2,
                });
                pendingServers =
                    isCurrentTarget() && inputs.isOpen
                        ? state.busyServerName
                            ? state.servers
                            : await readServers(false)
                        : undefined;
                if (mountSignal.aborted) {
                    return;
                }
                updateState({
                    isPolling: false,
                });
            }
        }

        async function changeServer({
            serverName,
            call,
        }: Readonly<{
            serverName: string;
            call: () => Promise<
                Readonly<{
                    servers: McpServer[];
                    error: string;
                }>
            >;
        }>) {
            if (!isCurrentTarget() || state.busyServerName) {
                return;
            }
            updateState({
                busyServerName: serverName,
                serverChangesStarted: state.serverChangesStarted + 1,
                error: '',
            });
            const servers = await showReply(call);
            if (mountSignal.aborted) {
                return;
            }
            updateState({
                busyServerName: '',
            });
            await pollWhilePending(servers);
        }

        /** Shows the sign-in `reply` started for `serverName`. */
        function showSignIn({
            serverName,
            reply,
        }: Readonly<{
            serverName: string;
            reply: Readonly<{
                authUrl: string;
                isCallbackExpected: boolean;
            }>;
        }>) {
            if (!isCurrentTarget()) {
                return;
            }
            updateState({
                callbackUrl: '',
                signIn: reply.authUrl
                    ? {
                          targetKey,
                          serverName,
                          authUrl: reply.authUrl,
                          isCallbackExpected: reply.isCallbackExpected,
                      }
                    : undefined,
            });
        }

        async function addServer() {
            const serverName = state.newServerName.trim();
            const serverUrl = state.newServerUrl.trim();
            if (state.busyServerName || !serverName || !serverUrl) {
                return;
            }
            await changeServer({
                serverName,
                async call() {
                    const reply = await buildClient.call('addMcpServer', {
                        target,
                        serverName,
                        serverUrl,
                    });
                    showSignIn({
                        serverName,
                        reply,
                    });
                    if (!reply.error && isCurrentTarget()) {
                        updateState({
                            isAddFormOpen: false,
                            newServerName: '',
                            newServerUrl: '',
                        });
                    }
                    return reply;
                },
            });
        }

        if (inputs.isOpen !== state.wasOpen) {
            updateState({
                wasOpen: inputs.isOpen,
            });
            if (inputs.isOpen) {
                updateState({
                    error: '',
                });
                void readServers(true).then(pollWhilePending);
            }
        }

        function renderServerRows(servers: ReadonlyArray<Readonly<McpServer>>) {
            const busyServerName = state.busyServerName;
            const signIn = state.signIn;
            const callbackUrl = state.callbackUrl;
            return guard(
                [
                    servers,
                    targetKey,
                    mountSignal,
                    busyServerName,
                    signIn,
                    callbackUrl,
                ],
                () => {
                    const targetSignIn = signIn?.targetKey === targetKey ? signIn : undefined;
                    return servers.map((server) => {
                        const serverName = server.name;
                        const rowSignIn =
                            targetSignIn?.serverName === serverName ? targetSignIn : undefined;
                        return guard(
                            [
                                server,
                                targetKey,
                                mountSignal,
                                !!busyServerName,
                                busyServerName === serverName,
                                rowSignIn,
                                rowSignIn?.isCallbackExpected ? callbackUrl : undefined,
                            ],
                            () => {
                                return renderServerRowContents({
                                    server,
                                    signIn: rowSignIn,
                                });
                            },
                        );
                    });
                },
            );
        }

        function renderServerRowContents({
            server,
            signIn,
        }: Readonly<{server: Readonly<McpServer>; signIn: typeof state.signIn}>) {
            const isBusy = !!state.busyServerName;
            const isEnabled = server.state !== McpServerState.Disabled;
            const toggleLabel = isEnabled ? `Turn off ${server.name}` : `Turn on ${server.name}`;
            const isConnected = server.state === McpServerState.Connected;
            const scopeLabel = isConnected && server.scope ? `${server.scope} · ` : server.scope;
            const isSignInForced = server.state !== McpServerState.NeedsAuth;
            const signInLabel = isSignInForced
                ? `Sign in to ${server.name} again`
                : `Sign in to ${server.name}`;
            return html`
                <div class="server ${isEnabled ? '' : 'off'}">
                    <${ViraCheckbox.assign({
                        value: isEnabled,
                        isDisabled: isBusy,
                        fillWhenUnchecked: true,
                    })}
                        ${guard([toggleLabel], () => tooltip(toggleLabel))}
                        ${listen(ViraCheckbox.events.valueChange, async (event) => {
                            if (isBusy) {
                                return;
                            }
                            await changeServer({
                                serverName: server.name,
                                call() {
                                    return buildClient.call('setMcpServerEnabled', {
                                        target,
                                        serverName: server.name,
                                        isEnabled: event.detail,
                                    });
                                },
                            });
                        })}
                    ></${ViraCheckbox}>
                    <div class="details">
                        <div class="name-row">
                            <span class="name">${server.name}</span>
                            ${renderStatusTag(server.state, state.busyServerName === server.name)}
                        </div>
                        <span class="muted">
                            ${isConnected
                                ? `${scopeLabel}${server.toolCount} ${server.toolCount === 1 ? 'tool' : 'tools'}`
                                : scopeLabel}
                        </span>
                        ${server.error
                            ? html`
                                  <span class="error">${server.error}</span>
                              `
                            : nothing}
                        ${signIn
                            ? html`
                                  <div class="sign-in">
                                      <${ViraLink.assign({
                                          link: {
                                              url: signIn.authUrl,
                                              newTab: true,
                                          },
                                      })}>
                                          Open sign-in page
                                      </${ViraLink}>
                                      ${signIn.isCallbackExpected
                                          ? html`
                                                <span class="muted">
                                                    If sign-in ends on a localhost page that won't
                                                    load, paste that page's address here.
                                                </span>
                                                <div class="callback-row">
                                                    <${ViraInput.assign({
                                                        value: state.callbackUrl,
                                                        placeholder: 'http://localhost:…',
                                                        disableBrowserHelps: true,
                                                        disabled: isBusy,
                                                    })}
                                                        ${listen(
                                                            ViraInput.events.valueChange,
                                                            (event) => {
                                                                updateState({
                                                                    callbackUrl: event.detail,
                                                                });
                                                            },
                                                        )}
                                                    ></${ViraInput}>
                                                    <${ViraButton.assign({
                                                        text: 'Finish',
                                                        buttonSize: ViraSize.Small,
                                                        isDisabled:
                                                            isBusy || !state.callbackUrl.trim(),
                                                    })}
                                                        ${listen('click', async () => {
                                                            const callbackUrl =
                                                                state.callbackUrl.trim();
                                                            if (isBusy || !callbackUrl) {
                                                                return;
                                                            }
                                                            await changeServer({
                                                                serverName: server.name,
                                                                call() {
                                                                    return buildClient.call(
                                                                        'submitMcpSignInCallback',
                                                                        {
                                                                            target,
                                                                            serverName: server.name,
                                                                            callbackUrl,
                                                                        },
                                                                    );
                                                                },
                                                            });
                                                        })}
                                                    ></${ViraButton}>
                                                </div>
                                            `
                                          : html`
                                                <span class="muted">
                                                    Reconnect it once you've signed in.
                                                </span>
                                            `}
                                  </div>
                              `
                            : nothing}
                    </div>
                    ${!isSignInForced || (isEnabled && server.isSignInSupported)
                        ? html`
                              <${ViraButton.assign({
                                  icon: isSignInForced ? forcedSignInIcon : signInIcon,
                                  color: ViraColorVariant.Neutral,
                                  buttonEmphasis: ViraEmphasis.Subtle,
                                  buttonSize: ViraSize.Small,
                                  isDisabled: isBusy,
                              })}
                                  ${guard([signInLabel], () => tooltip(signInLabel))}
                                  aria-label=${signInLabel}
                                  ${listen('click', async () => {
                                      if (isBusy) {
                                          return;
                                      }
                                      await changeServer({
                                          serverName: server.name,
                                          async call() {
                                              const reply = await buildClient.call(
                                                  'signInMcpServer',
                                                  {
                                                      target,
                                                      serverName: server.name,
                                                      isSignInForced,
                                                  },
                                              );
                                              showSignIn({
                                                  serverName: server.name,
                                                  reply,
                                              });
                                              return reply;
                                          },
                                      });
                                  })}
                              ></${ViraButton}>
                          `
                        : nothing}
                    ${isEnabled
                        ? html`
                              <${ViraButton.assign({
                                  icon: reconnectIcon,
                                  color: ViraColorVariant.Neutral,
                                  buttonEmphasis: ViraEmphasis.Subtle,
                                  buttonSize: ViraSize.Small,
                                  isDisabled: isBusy,
                              })}
                                  ${guard([server.name], () => {
                                      return tooltip(`Reconnect ${server.name}`);
                                  })}
                                  aria-label=${`Reconnect ${server.name}`}
                                  ${listen('click', async () => {
                                      if (isBusy) {
                                          return;
                                      }
                                      await changeServer({
                                          serverName: server.name,
                                          call() {
                                              return buildClient.call('reconnectMcpServer', {
                                                  target,
                                                  serverName: server.name,
                                              });
                                          },
                                      });
                                  })}
                              ></${ViraButton}>
                          `
                        : nothing}
                    ${server.isRemovable
                        ? html`
                              <${ViraButton.assign({
                                  icon: removeIcon,
                                  color: ViraColorVariant.Neutral,
                                  buttonEmphasis: ViraEmphasis.Subtle,
                                  buttonSize: ViraSize.Small,
                                  isDisabled: isBusy,
                              })}
                                  ${guard([server.name], () => {
                                      return tooltip(`Remove ${server.name}`);
                                  })}
                                  aria-label=${`Remove ${server.name}`}
                                  ${listen('click', async () => {
                                      if (isBusy) {
                                          return;
                                      }
                                      await changeServer({
                                          serverName: server.name,
                                          call() {
                                              return buildClient.call('removeMcpServer', {
                                                  target,
                                                  serverName: server.name,
                                              });
                                          },
                                      });
                                  })}
                              ></${ViraButton}>
                          `
                        : nothing}
                </div>
            `;
        }

        function renderAddForm() {
            return state.isAddFormOpen
                ? html`
                      <div class="add-form">
                          <${ViraInput.assign({
                              value: state.newServerName,
                              placeholder: 'Name, such as linear',
                              disableBrowserHelps: true,
                              disabled: !!state.busyServerName,
                          })}
                              ${listen(ViraInput.events.valueChange, (event) => {
                                  updateState({
                                      newServerName: event.detail,
                                  });
                              })}
                          ></${ViraInput}>
                          <${ViraInput.assign({
                              value: state.newServerUrl,
                              placeholder: 'https://…/mcp',
                              disableBrowserHelps: true,
                              disabled: !!state.busyServerName,
                          })}
                              ${listen(ViraInput.events.valueChange, (event) => {
                                  updateState({
                                      newServerUrl: event.detail,
                                  });
                              })}
                          ></${ViraInput}>
                          <span class="muted">
                              Claude chats get it right away. Codex and Antigravity chats get it
                              when they next start.
                          </span>
                          <div class="add-buttons">
                              <${ViraButton.assign({
                                  text: 'Add and sign in',
                                  buttonSize: ViraSize.Small,
                                  isDisabled:
                                      !!state.busyServerName ||
                                      !state.newServerName.trim() ||
                                      !state.newServerUrl.trim(),
                              })}
                                  ${listen('click', addServer)}
                              ></${ViraButton}>
                              <${ViraButton.assign({
                                  text: 'Cancel',
                                  color: ViraColorVariant.Neutral,
                                  buttonEmphasis: ViraEmphasis.Subtle,
                                  buttonSize: ViraSize.Small,
                              })}
                                  ${listen('click', () => {
                                      updateState({
                                          isAddFormOpen: false,
                                      });
                                  })}
                              ></${ViraButton}>
                          </div>
                      </div>
                  `
                : html`
                      <${ViraButton.assign({
                          text: 'Add server',
                          icon: addIcon,
                          color: ViraColorVariant.Neutral,
                          buttonEmphasis: ViraEmphasis.Subtle,
                          buttonSize: ViraSize.Small,
                      })}
                          ${listen('click', () => {
                              updateState({
                                  isAddFormOpen: true,
                              });
                          })}
                          class="add-button"
                      ></${ViraButton}>
                  `;
        }

        const servers = state.servers;
        const {triggerLabel} = readServerListSummary(servers);

        /** Opens or closes the menu when the chat changes `isOpen`, such as for `/mcp`. */
        const menuControls = state.menuControls;
        if (
            menuControls &&
            menuControls.isOpen() !== inputs.isOpen &&
            !mountsWithPendingMenuSync.has(mountSignal)
        ) {
            mountsWithPendingMenuSync.add(mountSignal);
            /** Waits for the trigger to render, since a popover that isn't in the page can't open. */
            queueMicrotask(() => {
                mountsWithPendingMenuSync.delete(mountSignal);
                if (mountSignal.aborted) {
                    return;
                }
                const currentControls = state.menuControls;
                if (!currentControls || currentControls.isOpen() === inputs.isOpen) {
                    return;
                }
                if (inputs.isOpen) {
                    currentControls.show();
                } else {
                    currentControls.hide();
                }
            });
        }

        function renderMenu() {
            return html`
                <${inputs.isMobile ? mcpModalMenu : mcpPopoverMenu}
                    ${listen(VirAiChatChipMenu.events.init, (event) => {
                        updateState({
                            menuControls: event.detail,
                        });
                    })}
                    ${listen(VirAiChatChipMenu.events.openChange, (event) => {
                        dispatch(
                            new events.openChange({
                                detail: event.detail,
                            }),
                        );
                    })}
                >
                    <span
                        class="chip ${inputs.isOpen ? 'open' : ''}"
                        slot=${VirAiChatChipMenu.slotNames['vir-ai-chat-chip-menu-trigger']}
                        aria-label=${triggerLabel}
                        ${guard([triggerLabel], () => tooltip(triggerLabel))}
                    >
                        <${plugIconBinding}></${ViraIcon}>
                    </span>
                    ${inputs.isOpen
                        ? html`
                              <div
                                  class="popover"
                                  slot=${VirAiChatChipMenu.slotNames['vir-ai-chat-chip-menu-menu']}
                                  role="dialog"
                                  aria-label=${mcpServersTitle}
                              >
                                  ${inputs.isMobile
                                      ? nothing
                                      : html`
                                            <div class="heading">${mcpServersTitle}</div>
                                        `}
                                  ${state.error
                                      ? html`
                                            <span class="error">${state.error}</span>
                                        `
                                      : nothing}
                                  ${servers
                                      ? servers.length
                                          ? html`
                                                <div class="servers">
                                                    ${renderServerRows(servers)}
                                                </div>
                                            `
                                          : html`
                                                <span class="muted">
                                                    No MCP servers are set up here.
                                                </span>
                                            `
                                      : html`
                                            <span class="muted">Connecting to MCP servers…</span>
                                        `}
                                  ${renderAddForm()}
                                  <span class="muted">
                                      Turning off an Agent Storm server turns it off in every chat.
                                      A Codex server turns off in every Codex chat, and any other in
                                      new chats in this folder.
                                  </span>
                              </div>
                          `
                        : nothing}
                </${VirAiChatChipMenu}>
            `;
        }

        return inputs.isOpen
            ? renderMenu()
            : guard(
                  [
                      inputs.isMobile,
                      triggerLabel,
                  ],
                  renderMenu,
              );
    },
});
