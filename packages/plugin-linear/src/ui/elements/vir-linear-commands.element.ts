import {type AppContext, defineAppElement} from '@agent-storm/core/frontend';
import {
    buildActivityId,
    findBuildState,
    findThreadRepos,
    openThreadDraft,
} from '@agent-storm/plugin-build';
import {check} from '@augment-vir/assert';
import {css, html, listen, nothing} from 'element-vir';
import {
    createSizedIcon,
    LucideMessageSquareIcon,
    LucidePlusIcon,
    renderMenuItemEntries,
    tooltip,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraIcon,
    ViraMenuTrigger,
    ViraSize,
    viraThemeByKeys,
} from 'vira';
import {type LinearIssue} from '../../linear-api.js';
import {type LinearState} from '../../util/linear-state.js';
import {findTicketIds} from '../../util/ticket-ids.js';

const threadIcon = createSizedIcon(LucideMessageSquareIcon, 14);

/** What a thread started from the issue begins with: the issue's id, title, link, and description. */
function toDraftText(issue: Readonly<LinearIssue>) {
    return [
        `${issue.identifier}: ${issue.title}`,
        issue.url,
        issue.description,
    ]
        .filter(check.isTruthy)
        .join('\n\n');
}

/**
 * Agent Storm's side of an issue: the Build threads whose title, branch, or folder includes its id,
 * and a button that starts a thread about it. Shows nothing while Build is off.
 */
export const VirLinearCommands = defineAppElement<{
    context: AppContext;
    linearState: LinearState;
    issue: Readonly<LinearIssue>;
}>()({
    tagName: 'vir-linear-commands',
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            gap: 4px;
            font-size: 13px;
        }

        .row {
            display: flex;
            align-items: center;
            gap: 8px;
            min-height: 28px;
        }

        .link {
            display: flex;
            flex-grow: 1;
            align-items: center;
            gap: 8px;
            min-width: 0;
            padding: 4px 6px;
            border: none;
            border-radius: 4px;
            background: none;
            color: inherit;
            font: inherit;
            text-align: start;
            cursor: pointer;

            &:hover {
                background-color: ${viraThemeByKeys.grey['behind-fg']['small-body'].background
                    .value};
            }
        }

        .name {
            min-width: 0;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }

        .detail {
            flex-shrink: 0;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
            font-size: 12px;
        }
    `,
    render({inputs}) {
        const buildState = findBuildState(inputs.context);
        if (!buildState) {
            return nothing;
        }
        const folderInfo = inputs.context.folderData.value.folderInfo;
        const teamKeys = [
            ...(inputs.linearState.workspace.value?.teamKeys || []),
            inputs.issue.team.key,
        ];

        function namesIssue(names: ReadonlyArray<string | null | undefined>) {
            return findTicketIds({
                names: names.filter(check.isTruthy),
                teamKeys,
            }).includes(inputs.issue.identifier);
        }

        const threads = (buildState.threads.value || []).filter((thread) => {
            const folder = folderInfo.get(thread.cwd);
            return namesIssue([
                thread.title,
                thread.worktreeBranch,
                folder?.name,
                folder?.branch,
            ]);
        });
        const hiddenRepoPaths = (inputs.context.folderData.value.snapshot?.repos || [])
            .filter((repo) => repo.hiddenAtMs)
            .map((repo) => repo.path);
        const repos = findThreadRepos(inputs.context).filter((repo) => {
            return !hiddenRepoPaths.includes(repo.path);
        });

        function startThread(repoPath: string) {
            openThreadDraft({
                context: inputs.context,
                repoPath,
                text: toDraftText(inputs.issue),
                title: `${inputs.issue.identifier} ${inputs.issue.title}`,
            });
        }

        return html`
            ${threads.map((thread) => {
                return html`
                    <div class="row">
                        <button
                            class="link"
                            ${listen('click', () => {
                                inputs.context.navigate([
                                    buildActivityId,
                                    thread.id,
                                ]);
                            })}
                        >
                            <${ViraIcon.assign({
                                icon: threadIcon,
                            })}></${ViraIcon}>
                            <span class="name">${thread.title || 'Untitled thread'}</span>
                            <span class="detail">
                                ${folderInfo.get(thread.cwd)?.name || thread.cwd}
                            </span>
                        </button>
                    </div>
                `;
            })}
            <div class="row">
                <${ViraMenuTrigger.assign({})}>
                    <${ViraButton.assign({
                        text: 'Start thread in…',
                        icon: LucidePlusIcon,
                        buttonSize: ViraSize.Small,
                        buttonEmphasis: ViraEmphasis.Subtle,
                        color: ViraColorVariant.Neutral,
                    })}
                        slot=${ViraMenuTrigger.slotNames['vira-menu-trigger-trigger']}
                        ${tooltip(
                            `Start a Build thread about ${inputs.issue.identifier}, with its description as the first message`,
                        )}
                    ></${ViraButton}>
                    ${renderMenuItemEntries(
                        repos.map((repo) => {
                            return {
                                content: repo.name,
                                onClick() {
                                    startThread(repo.path);
                                },
                            };
                        }),
                    )}
                </${ViraMenuTrigger}>
            </div>
        `;
    },
});
