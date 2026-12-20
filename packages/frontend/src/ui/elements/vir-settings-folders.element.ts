import {
    FolderSettingsApproval,
    folderSettingsApprovalEndpoint,
    FolderSettingsDecision,
    folderSettingsEndpoint,
    updateUserEndpoint,
    UserRole,
    usersEndpoint,
    type FolderInfo,
    type Settings,
} from '@agent-storm/common';
import {
    defineAppElement,
    fetchApi,
    settingsCardCss,
    VirFolderTrust,
    VirSettingsRow,
    type ValueUpdate,
} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {extractErrorMessage} from '@augment-vir/common';
import {HttpMethod} from '@rest-vir/api';
import {asyncProp, css, defineElementEvent, html, listen, nothing} from 'element-vir';
import {ViraButton, ViraCheckbox, ViraColorVariant, ViraEmphasis, ViraInput, ViraSize} from 'vira';

const approvalLabels: Readonly<Record<FolderSettingsApproval, string>> = {
    [FolderSettingsApproval.NotNeeded]: '',
    [FolderSettingsApproval.NeedsApproval]: 'Needs approval.',
    [FolderSettingsApproval.Approved]: 'Approved.',
    [FolderSettingsApproval.Denied]: 'Denied.',
};

export function toFolderLabel(
    folder: Readonly<FolderInfo>,
    folderInfo: ReadonlyMap<string, FolderInfo>,
) {
    const parentName = folder.parentRepoPath && folderInfo.get(folder.parentRepoPath)?.name;
    return parentName ? `${parentName} / ${folder.name}` : folder.name;
}

/**
 * The Settings modal's per-folder overrides. A worktree inherits its worktree root's AI, and shares
 * its repo's init command. Also lists the folder's own settings files, which apply beneath the
 * user's choices here and can't be edited from the app.
 */
export const VirSettingsFolders = defineAppElement<{
    settings: Readonly<Settings>;
    folderInfo: ReadonlyMap<string, FolderInfo>;
    /** The folder being edited. */
    folder: Readonly<FolderInfo>;
}>()({
    tagName: 'vir-settings-folders',
    events: {
        settingsChange: defineElementEvent<ValueUpdate<Settings>>(),
    },
    state() {
        return {
            folderFiles: asyncProp({
                async updateCallback({folder}: Readonly<{folder: string}>) {
                    return (
                        await fetchApi(folderSettingsEndpoint, HttpMethod.Post, {
                            requestData: {
                                folder,
                            },
                        })
                    ).files;
                },
            }),
            members: asyncProp({
                async updateCallback() {
                    return (await fetchApi(usersEndpoint, HttpMethod.Get)).users.filter(
                        (user) => user.role === UserRole.Restricted,
                    );
                },
            }),
            isSavingAccess: false,
            accessError: '',
            approvalError: '',
            isSavingApproval: false,
        };
    },
    init({state}) {
        state.members.update();
    },
    styles: css`
        ${settingsCardCss}

        :host {
            display: flex;
            flex-direction: column;
            gap: 16px;
        }

        .settings-file {
            display: flex;
            flex-direction: column;
            gap: 8px;
            padding: 12px 16px;
            min-width: 0;

            & pre {
                margin: 0;
                overflow-x: auto;
                font-family: ui-monospace, monospace;
                font-size: 12px;
            }
        }

        .file-header {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            gap: 8px;
        }

        .file-path {
            font-family: ui-monospace, monospace;
            font-size: 12px;
            overflow-wrap: anywhere;
        }
    `,
    render({inputs: {folder, folderInfo, settings}, state, dispatch, events, updateState}) {
        function changeSettings(update: ValueUpdate<Settings>) {
            dispatch(
                new events.settingsChange({
                    detail: update,
                }),
            );
        }

        if (folder.trustedFolder) {
            state.folderFiles.update({
                folder: folder.path,
            });
        }

        function renderSettingsFiles() {
            const files = state.folderFiles.value;
            if (!check.isArray(files)) {
                return files instanceof Error
                    ? html`
                          <div class="card-hint">${files.message}</div>
                      `
                    : nothing;
            }
            async function saveApproval(
                params: Readonly<{
                    path: string;
                    contentHash: string;
                    decision: FolderSettingsDecision;
                }>,
            ) {
                updateState({
                    isSavingApproval: true,
                    approvalError: '',
                });
                try {
                    await fetchApi(folderSettingsApprovalEndpoint, HttpMethod.Put, {
                        requestData: {
                            path: params.path,
                            contentHash: params.contentHash,
                            decision: params.decision,
                        },
                    });
                    state.folderFiles.forceUpdate({
                        folder: folder.path,
                    });
                    updateState({
                        isSavingApproval: false,
                    });
                } catch (error) {
                    updateState({
                        isSavingApproval: false,
                        approvalError: extractErrorMessage(error),
                    });
                }
            }

            return files.length
                ? html`
                      ${state.approvalError
                          ? html`
                                <div class="card-hint">${state.approvalError}</div>
                            `
                          : nothing}
                      ${files.map((file) => {
                          const isApproved = file.approval === FolderSettingsApproval.Approved;
                          const canApprove =
                              !!file.contentHash &&
                              file.approval !== FolderSettingsApproval.NotNeeded;
                          return html`
                              <div class="settings-file">
                                  <div class="file-header">
                                      <span class="file-path">${file.path}</span>
                                      <span class="card-hint">
                                          ${approvalLabels[file.approval]}
                                      </span>
                                      ${canApprove
                                          ? html`
                                                <${ViraButton.assign({
                                                    text: isApproved ? 'Revoke' : 'Approve',
                                                    buttonSize: ViraSize.Small,
                                                    buttonEmphasis: ViraEmphasis.Subtle,
                                                    color: ViraColorVariant.Neutral,
                                                    isDisabled: state.isSavingApproval,
                                                })}
                                                    ${listen('click', async () => {
                                                        if (state.isSavingApproval) {
                                                            return;
                                                        }
                                                        await saveApproval({
                                                            path: file.path,
                                                            contentHash: file.contentHash,
                                                            decision: isApproved
                                                                ? FolderSettingsDecision.Clear
                                                                : FolderSettingsDecision.Approve,
                                                        });
                                                    })}
                                                ></${ViraButton}>
                                            `
                                          : nothing}
                                  </div>
                                  ${file.problem
                                      ? html`
                                            <span class="card-hint">${file.problem}</span>
                                        `
                                      : nothing}
                                  ${canApprove && !isApproved
                                      ? html`
                                            <span class="card-hint">
                                                Approving lets this file run commands and code. It
                                                covers this file's text as it is now, not files it
                                                imports.
                                            </span>
                                        `
                                      : nothing}
                                  ${file.contents
                                      ? html`
                                            <pre>${file.contents}</pre>
                                        `
                                      : nothing}
                              </div>
                          `;
                      })}
                  `
                : html`
                      <div class="card-hint">
                          No settings files. A repo can set its defaults in
                          .agent-storm/agent-storm.config.ts (or .js, .json, .yaml, or .toml) in any
                          folder from this one up to your home folder.
                      </div>
                  `;
        }

        const repoPath = folder.parentRepoPath || folder.path;
        const repoName =
            repoPath === folder.path ? undefined : folderInfo.get(repoPath)?.name || repoPath;
        function renderMembers() {
            const members = state.members.value;
            if (!check.isArray(members)) {
                return html`
                    <div class="card-hint">
                        ${members instanceof Error ? members.message : 'Loading members…'}
                    </div>
                `;
            } else if (members.length) {
                return members.map((member) => {
                    return html`
                        <${VirSettingsRow.assign({
                            rowTitle: member.username,
                        })}>
                            <${ViraCheckbox.assign({
                                attributePassthrough: {
                                    'custom-checkbox': {
                                        'aria-label': member.username,
                                    },
                                },
                                value: !!member.access?.folders.includes(repoPath),
                                isDisabled: state.isSavingAccess,
                                fillWhenChecked: true,
                            })}
                                ${listen(ViraCheckbox.events.valueChange, async (event) => {
                                    updateState({
                                        isSavingAccess: true,
                                        accessError: '',
                                    });
                                    try {
                                        const result = await fetchApi(
                                            updateUserEndpoint,
                                            HttpMethod.Patch,
                                            {
                                                requestData: {
                                                    userId: member.id,
                                                    folder: repoPath,
                                                    isAllowed: event.detail,
                                                },
                                            },
                                        );
                                        if ('errorMessage' in result) {
                                            updateState({
                                                accessError: result.errorMessage,
                                            });
                                        }
                                        state.members.forceUpdate();
                                    } catch (error) {
                                        updateState({
                                            accessError: extractErrorMessage(error),
                                        });
                                    } finally {
                                        updateState({
                                            isSavingAccess: false,
                                        });
                                    }
                                })}
                            ></${ViraCheckbox}>
                        </${VirSettingsRow}>
                    `;
                });
            } else {
                return html`
                    <div class="card-hint">Add a member in Users to share this folder.</div>
                `;
            }
        }

        const initCommand =
            settings.folderPostWorktreeCmds.find((entry) => entry.folder === repoPath)
                ?.postWorktreeCmd || '';

        /** An empty command falls back to the folder's settings files, then the default. */
        function setInitCommand(postWorktreeCmd: string) {
            changeSettings((current) => {
                return {
                    ...current,
                    folderPostWorktreeCmds: [
                        ...current.folderPostWorktreeCmds.filter(
                            (entry) => entry.folder !== repoPath,
                        ),
                        ...(postWorktreeCmd
                            ? [
                                  {
                                      folder: repoPath,
                                      postWorktreeCmd,
                                  },
                              ]
                            : []),
                    ],
                };
            });
        }

        const reviewSkill =
            settings.folderReviewSkills.find((entry) => entry.folder === repoPath)?.reviewSkill ||
            '';

        /** An empty skill falls back to the default. */
        function setReviewSkill(newReviewSkill: string) {
            changeSettings((current) => {
                return {
                    ...current,
                    folderReviewSkills: [
                        ...current.folderReviewSkills.filter((entry) => entry.folder !== repoPath),
                        ...(newReviewSkill
                            ? [
                                  {
                                      folder: repoPath,
                                      reviewSkill: newReviewSkill,
                                  },
                              ]
                            : []),
                    ],
                };
            });
        }

        return html`
            <span class="card-title">
                Folder access
                <small>Admins always have access</small>
            </span>
            <div class="card">
                <div class="card-hint">
                    Share ${repoName || folder.name} and its worktrees with these members.
                </div>
                ${renderMembers()}
                ${state.accessError
                    ? html`
                          <div class="card-hint">${state.accessError}</div>
                      `
                    : nothing}
            </div>
            <span class="card-title">
                New worktrees
                <small>Everyone using this repo</small>
            </span>
            <div class="card">
                <${VirSettingsRow.assign({
                    rowTitle: 'Init command',
                    description: repoName
                        ? `Runs in every new worktree of ${repoName}.`
                        : 'Runs in each new worktree of this repo.',
                    isModified: !!initCommand,
                })}
                    ${listen(VirSettingsRow.events.reset, () => {
                        setInitCommand('');
                    })}
                >
                    <${ViraInput.assign({
                        value: initCommand,
                        placeholder: settings.postWorktreeCmd
                            ? `Default: ${settings.postWorktreeCmd}`
                            : 'None',
                        showClearButton: true,
                        disableBrowserHelps: true,
                    })}
                        ${listen(ViraInput.events.valueChange, (event) => {
                            setInitCommand(event.detail);
                        })}
                    ></${ViraInput}>
                </${VirSettingsRow}>
                <${VirSettingsRow.assign({
                    rowTitle: 'Review skill',
                    description: repoName
                        ? `Reviews ${repoName} before opening a PR. A settings file can override this.`
                        : 'Reviews changes before opening a PR. A settings file can override this.',
                    isModified: !!reviewSkill,
                })}
                    ${listen(VirSettingsRow.events.reset, () => {
                        setReviewSkill('');
                    })}
                >
                    <${ViraInput.assign({
                        value: reviewSkill,
                        placeholder: settings.reviewSkill
                            ? `Default: ${settings.reviewSkill}`
                            : 'None',
                        showClearButton: true,
                        disableBrowserHelps: true,
                    })}
                        ${listen(ViraInput.events.valueChange, (event) => {
                            setReviewSkill(event.detail);
                        })}
                    ></${ViraInput}>
                </${VirSettingsRow}>
            </div>
            <span class="card-title">Folder trust</span>
            <div class="card">
                <${VirFolderTrust.assign({
                    folder: folder.path,
                    trustedFolder: folder.trustedFolder,
                    refusedFolder: folder.refusedFolder,
                })}></${VirFolderTrust}>
            </div>
            <span class="card-title">Settings files</span>
            <div class="card">
                ${folder.trustedFolder
                    ? renderSettingsFiles()
                    : html`
                          <div class="card-hint">
                              This folder's settings files apply once it's trusted.
                          </div>
                      `}
            </div>
        `;
    },
});
