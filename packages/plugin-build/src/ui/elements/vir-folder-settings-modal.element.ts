import {
    FolderSettingsApproval,
    folderSettingsApprovalEndpoint,
    FolderSettingsDecision,
    folderSettingsEndpoint,
    folderSettingsOpenEndpoint,
} from '@agent-storm/common';
import {defineAppElement, fetchApi, type AppContext} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {awaitedForEach, extractErrorMessage} from '@augment-vir/common';
import {HttpMethod} from '@rest-vir/api';
import {asyncProp, css, defineElementEvent, html, listen, nothing} from 'element-vir';
import {
    createColoredIcon,
    createSizedIcon,
    LucideCircleExclamationPointIcon,
    LucideFileCogIcon,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraModal,
    viraThemeByKeys,
} from 'vira';

/** Marks a folder settings file that waits on approval. Thread rows show only `file`. */
export const unapprovedSettingsIcons = {
    file: createColoredIcon(createSizedIcon(LucideFileCogIcon, 14), {
        'vira-icon-stroke-color': viraThemeByKeys.red.foreground.header.foreground.value,
    }),
    alert: createColoredIcon(createSizedIcon(LucideCircleExclamationPointIcon, 14), {
        'vira-icon-stroke-color': viraThemeByKeys.red.foreground.header.foreground.value,
    }),
};

const approvalLabels: Readonly<Record<FolderSettingsApproval, string>> = {
    [FolderSettingsApproval.NotNeeded]:
        'Applies without approval, since nothing in it runs commands or code.',
    [FolderSettingsApproval.NeedsApproval]: 'Waits on your approval.',
    [FolderSettingsApproval.Changed]:
        'Changed since you approved it, so it waits on your approval again.',
    [FolderSettingsApproval.Approved]: 'Approved.',
    [FolderSettingsApproval.Denied]: 'Denied, so it stays ignored until its text changes.',
};

/**
 * Shows a folder's Agent Storm settings files and asks the user to approve or deny the ones that
 * run commands or code. Render it only while it should show: it loads the files each time.
 */
export const VirFolderSettingsModal = defineAppElement<{
    context: AppContext;
    folder: string;
}>()({
    tagName: 'vir-folder-settings-modal',
    events: {
        close: defineElementEvent<void>(),
        /** Sent once the server saved the user's approval or denial, before `close`. */
        decide: defineElementEvent<void>(),
    },
    state() {
        return {
            files: asyncProp({
                async updateCallback({folder}: Readonly<{folder: string}>) {
                    return (
                        await fetchApi(folderSettingsEndpoint, HttpMethod.Post, {
                            requestData: {
                                folder,
                            },
                        })
                    ).files.filter((file) => file.contentHash);
                },
            }),
            isSaving: false,
            error: '',
        };
    },
    styles: css`
        .body {
            display: flex;
            flex-direction: column;
            gap: 12px;
            width: min(720px, calc(100dvw - 48px));
            max-width: 100%;
            box-sizing: border-box;
        }

        p {
            margin: 0;
        }

        .hint {
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
            font-size: 13px;
        }

        .error {
            color: ${viraThemeByKeys.red.foreground.body.foreground.value};
        }

        .file {
            display: flex;
            flex-direction: column;
            gap: 4px;
            min-width: 0;

            & pre {
                max-height: 50dvh;
                margin: 0;
                padding: 8px;
                overflow: auto;
                border-radius: 4px;
                background-color: ${viraThemeByKeys.grey['behind-bg'].body.foreground.value};
                font-family: ui-monospace, monospace;
                font-size: 12px;
            }
        }

        .path {
            overflow-wrap: anywhere;
            font-family: ui-monospace, monospace;
            font-size: 12px;
        }

        .footer {
            display: flex;
            flex-wrap: wrap;
            gap: 8px;
        }

        .decisions {
            display: flex;
            flex-grow: 1;
            justify-content: flex-end;
            gap: 8px;
        }
    `,
    render({inputs, state, updateState, dispatch, events}) {
        state.files.update({
            folder: inputs.folder,
        });
        const files = check.isArray(state.files.value) ? state.files.value : [];
        const decidableFiles = files.filter((file) => {
            return file.approval !== FolderSettingsApproval.NotNeeded;
        });
        const canDeny =
            !state.isSaving &&
            decidableFiles.some((file) => file.approval !== FolderSettingsApproval.Denied);
        const canApprove =
            !state.isSaving &&
            decidableFiles.some((file) => file.approval !== FolderSettingsApproval.Approved);

        function close() {
            dispatch(
                new events.close({
                    detail: undefined,
                }),
            );
        }

        async function runAction(action: () => Promise<void>) {
            if (state.isSaving) {
                return;
            }
            updateState({
                isSaving: true,
                error: '',
            });
            try {
                await action();
                updateState({
                    isSaving: false,
                });
            } catch (error) {
                updateState({
                    isSaving: false,
                    error: extractErrorMessage(error),
                });
            }
        }

        async function decide(decision: FolderSettingsDecision) {
            await runAction(async () => {
                /** Each save rewrites the whole app state, so they go one at a time. */
                await awaitedForEach(decidableFiles, async (file) => {
                    await fetchApi(folderSettingsApprovalEndpoint, HttpMethod.Put, {
                        requestData: {
                            path: file.path,
                            contentHash: file.contentHash,
                            decision,
                        },
                    });
                });
                await inputs.context.folderData.refresh();
                dispatch(
                    new events.decide({
                        detail: undefined,
                    }),
                );
                close();
            });
        }

        const filesView =
            state.files.value instanceof Error
                ? html`
                      <p class="error">${state.files.value.message}</p>
                  `
                : check.isArray(state.files.value)
                  ? files.length
                      ? files.map((file) => {
                            return html`
                                <div class="file">
                                    <span class="path">${file.path}</span>
                                    <span class="hint">${approvalLabels[file.approval]}</span>
                                    ${file.problem
                                        ? html`
                                              <span class="hint">${file.problem}</span>
                                          `
                                        : nothing}
                                    <pre>${file.contents}</pre>
                                </div>
                            `;
                        })
                      : html`
                            <p class="hint">This folder no longer has a settings file.</p>
                        `
                  : html`
                        <p class="hint">Loading…</p>
                    `;

        return html`
            <${ViraModal.assign({
                open: true,
                modalTitle:
                    files.length > 1 ? 'Agent Storm settings files' : 'Agent Storm settings file',
                modalSubtitle: inputs.folder,
            })}
                ${listen(ViraModal.events.modalClose, close)}
            >
                <div class="body">
                    ${decidableFiles.length
                        ? html`
                              <p>
                                  A folder's settings file comes from whoever wrote the repo,
                                  including the author of a PR you review. Agent Storm ignores it,
                                  or the parts of it that run commands, until you approve it.
                                  Approving lets it run commands and code, and covers its text as it
                                  is now, not files it imports.
                              </p>
                          `
                        : nothing}
                    ${filesView}
                    ${state.error
                        ? html`
                              <p class="error">${state.error}</p>
                          `
                        : nothing}
                    <div class="footer">
                        ${files.length
                            ? html`
                                  <${ViraButton.assign({
                                      text: 'Open in VS Code',
                                      buttonEmphasis: ViraEmphasis.Subtle,
                                      color: ViraColorVariant.Neutral,
                                      isDisabled: state.isSaving,
                                  })}
                                      ${listen('click', async () => {
                                          if (state.isSaving) {
                                              return;
                                          }
                                          await runAction(async () => {
                                              await Promise.all(
                                                  files.map(async (file) => {
                                                      await fetchApi(
                                                          folderSettingsOpenEndpoint,
                                                          HttpMethod.Post,
                                                          {
                                                              requestData: {
                                                                  path: file.path,
                                                              },
                                                          },
                                                      );
                                                  }),
                                              );
                                          });
                                      })}
                                  ></${ViraButton}>
                              `
                            : nothing}
                        <div class="decisions">
                            <${ViraButton.assign({
                                text: decidableFiles.length ? 'Cancel' : 'Close',
                                buttonEmphasis: ViraEmphasis.Subtle,
                                color: ViraColorVariant.Neutral,
                            })}
                                ${listen('click', close)}
                            ></${ViraButton}>
                            ${decidableFiles.length
                                ? html`
                                      <${ViraButton.assign({
                                          text: 'Deny',
                                          color: ViraColorVariant.Danger,
                                          isDisabled: !canDeny,
                                      })}
                                          ${listen('click', async () => {
                                              if (canDeny) {
                                                  await decide(FolderSettingsDecision.Deny);
                                              }
                                          })}
                                      ></${ViraButton}>
                                      <${ViraButton.assign({
                                          text: 'Approve',
                                          color: ViraColorVariant.Positive,
                                          isDisabled: !canApprove,
                                      })}
                                          ${listen('click', async () => {
                                              if (canApprove) {
                                                  await decide(FolderSettingsDecision.Approve);
                                              }
                                          })}
                                      ></${ViraButton}>
                                  `
                                : nothing}
                        </div>
                    </div>
                </div>
            </${ViraModal}>
        `;
    },
});
