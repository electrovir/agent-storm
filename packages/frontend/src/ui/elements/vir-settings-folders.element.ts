import {
    FolderSettingsApproval,
    folderSettingsApprovalEndpoint,
    FolderSettingsDecision,
    folderSettingsEndpoint,
    type FolderInfo,
    type Settings,
} from '@agent-storm/common';
import {
    defineAppElement,
    fetchApi,
    settingsCardCss,
    ThreadLayoutMode,
    threadLayoutRowText,
    toThreadLayoutChoiceKey,
    VirFolderTrust,
    VirSettingsRow,
    type UiLayoutObservable,
    type ValueUpdate,
} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {extractErrorMessage, getEnumValues} from '@augment-vir/common';
import {HttpMethod} from '@rest-vir/api';
import {asyncProp, css, defineElementEvent, html, listen, nothing} from 'element-vir';
import {ViraButton, ViraColorVariant, ViraDropdown, ViraEmphasis, ViraInput, ViraSize} from 'vira';

const approvalLabels: Readonly<Record<FolderSettingsApproval, string>> = {
    [FolderSettingsApproval.NotNeeded]: '',
    [FolderSettingsApproval.NeedsApproval]: 'Needs approval.',
    [FolderSettingsApproval.Approved]: 'Approved.',
    [FolderSettingsApproval.Denied]: 'Denied.',
};

function toFolderLabel(folder: Readonly<FolderInfo>, folderInfo: ReadonlyMap<string, FolderInfo>) {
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
    /** Holds the saved layouts and which one each folder's new threads start from. */
    uiLayout: UiLayoutObservable;
    folderInfo: ReadonlyMap<string, FolderInfo>;
    /** The folder being edited. */
    folder: string | undefined;
}>()({
    tagName: 'vir-settings-folders',
    events: {
        settingsChange: defineElementEvent<ValueUpdate<Settings>>(),
        folderSelect: defineElementEvent<string>(),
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
            approvalError: '',
            isSavingApproval: false,
        };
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
    render({inputs, state, dispatch, events, updateState}) {
        function changeSettings(update: ValueUpdate<Settings>) {
            dispatch(
                new events.settingsChange({
                    detail: update,
                }),
            );
        }

        const folder = inputs.folder ? inputs.folderInfo.get(inputs.folder) : undefined;
        if (folder) {
            state.folderFiles.update({
                folder: folder.path,
            });
        }
        const folderOptions = [...inputs.folderInfo.values()]
            .map((info) => {
                return {
                    value: info.path,
                    label: toFolderLabel(info, inputs.folderInfo),
                };
            })
            .toSorted((first, second) => first.label.localeCompare(second.label));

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
                    folder: string;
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
                        folder: params.folder,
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

            const folder = inputs.folder;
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
                              !!folder &&
                              !!file.contentHash &&
                              file.approval !== FolderSettingsApproval.NotNeeded;
                          return html`
                              <div class="settings-file">
                                  <div class="file-header">
                                      <span class="file-path">${file.path}</span>
                                      <span class="card-hint">
                                          ${approvalLabels[file.approval]}
                                      </span>
                                      ${canApprove && folder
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
                                                            folder,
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

        function renderFolderRows(selected: Readonly<FolderInfo>) {
            const settings = inputs.settings;
            const repoPath = selected.parentRepoPath || selected.path;
            const repoName =
                repoPath === selected.path
                    ? undefined
                    : inputs.folderInfo.get(repoPath)?.name || repoPath;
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
                settings.folderReviewSkills.find((entry) => entry.folder === repoPath)
                    ?.reviewSkill || '';

            /** An empty skill falls back to the default. */
            function setReviewSkill(newReviewSkill: string) {
                changeSettings((current) => {
                    return {
                        ...current,
                        folderReviewSkills: [
                            ...current.folderReviewSkills.filter(
                                (entry) => entry.folder !== repoPath,
                            ),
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

            const uiLayout = inputs.uiLayout;

            /** A row choosing the saved layout this folder's threads use in `mode`. */
            function renderLayoutRow(mode: ThreadLayoutMode) {
                const key = toThreadLayoutChoiceKey({
                    mode,
                    folder: repoPath,
                });
                const choice = uiLayout.getTabLayoutChoice(key) || '';
                const sharedChoice = uiLayout.getTabLayoutChoice(
                    toThreadLayoutChoiceKey({
                        mode,
                    }),
                );
                const {rowTitle, description, builtInLabel} = threadLayoutRowText[mode];

                /** An empty name falls back to the layout every folder uses. */
                function choose(name: string) {
                    uiLayout.setTabLayoutChoice({
                        key,
                        name,
                    });
                }

                return html`
                    <${VirSettingsRow.assign({
                        rowTitle,
                        description: `${description} Applies to ${repoName || 'this folder'} and its worktrees.`,
                        isModified: !!choice,
                    })}
                        ${listen(VirSettingsRow.events.reset, () => {
                            choose('');
                        })}
                    >
                        <${ViraDropdown.assign({
                            options: [
                                {
                                    value: '',
                                    label: `Default: ${sharedChoice || builtInLabel}`,
                                },
                                ...uiLayout.listNamedTabLayoutNames().map((name) => {
                                    return {
                                        value: name,
                                        label: name,
                                    };
                                }),
                            ],
                            selected: [
                                choice,
                            ],
                        })}
                            ${listen(ViraDropdown.events.selectedValuesChange, (event) => {
                                choose(event.detail[0] || '');
                            })}
                        ></${ViraDropdown}>
                    </${VirSettingsRow}>
                `;
            }

            return html`
                <span class="card-title">${toFolderLabel(selected, inputs.folderInfo)}</span>
                <div class="card">
                    ${getEnumValues(ThreadLayoutMode).map(renderLayoutRow)}
                    <${VirSettingsRow.assign({
                        rowTitle: 'Init command',
                        description: repoName
                            ? `Runs in each new worktree of ${repoName}, so every one of its worktrees shares it.`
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
                            ? `The slash command Agent Storm's worktree skills review ${repoName}'s work with before opening a PR. A settings file that sets reviewSkill overrides it.`
                            : "The slash command Agent Storm's worktree skills review this repo's work with before opening a PR. A settings file that sets reviewSkill overrides it.",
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
                <span class="card-title">Trust</span>
                <div class="card">
                    <${VirFolderTrust.assign({
                        folder: selected.path,
                        trustedFolder: selected.trustedFolder,
                    })}></${VirFolderTrust}>
                </div>
                <span class="card-title">Settings files</span>
                <div class="card">
                    ${selected.trustedFolder
                        ? renderSettingsFiles()
                        : html`
                              <div class="card-hint">
                                  This folder's settings files apply once it's trusted.
                              </div>
                          `}
                </div>
            `;
        }

        return html`
            <div class="card">
                <${VirSettingsRow.assign({
                    rowTitle: 'Folder',
                    description: 'The folder whose settings to override.',
                })}>
                    <${ViraDropdown.assign({
                        options: folderOptions,
                        selected: folder
                            ? [
                                  folder.path,
                              ]
                            : [],
                        placeholder: 'Pick a folder...',
                        isSearchable: true,
                    })}
                        ${listen(ViraDropdown.events.selectedValuesChange, (event) => {
                            const path = event.detail[0];
                            if (path) {
                                dispatch(
                                    new events.folderSelect({
                                        detail: path,
                                    }),
                                );
                            }
                        })}
                    ></${ViraDropdown}>
                </${VirSettingsRow}>
            </div>
            ${folder ? renderFolderRows(folder) : nothing}
        `;
    },
});
