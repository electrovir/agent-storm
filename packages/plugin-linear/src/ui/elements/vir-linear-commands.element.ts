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
    LucideChevronDownIcon,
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
import {createTicketIdMatcher} from '../../util/ticket-ids.js';

const threadIcon = createSizedIcon(LucideMessageSquareIcon, 14);
const chevronDownIcon = createSizedIcon(LucideChevronDownIcon, 14);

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
    accountId: string;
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
            gap: 4px;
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
        const workspace = inputs.linearState.workspaces.value[inputs.accountId];
        const matchesTicket = createTicketIdMatcher({
            identifier: inputs.issue.identifier,
            teamKeys: [
                ...(workspace?.teamKeys || []),
                inputs.issue.team.key,
            ],
        });
        const threads = matchesTicket
            ? (buildState.threads.value || []).filter((thread) => {
                  if (matchesTicket(thread.title) || matchesTicket(thread.worktreeBranch)) {
                      return true;
                  }
                  const folder = folderInfo.get(thread.cwd);
                  return matchesTicket(folder?.name) || matchesTicket(folder?.branch);
              })
            : [];
        const hiddenRepoPaths = (inputs.context.folderData.value.snapshot?.repos || [])
            .filter((repo) => repo.hiddenAtMs)
            .map((repo) => repo.path);
        const repos = findThreadRepos(inputs.context).filter((repo) => {
            return !hiddenRepoPaths.includes(repo.path);
        });
        const account = inputs.linearState.connection.value?.accounts.find(
            (entry) => entry.id === inputs.accountId,
        );
        const defaultRepo = account?.defaultFolderPath
            ? repos.find((repo) => repo.path === account.defaultFolderPath)
            : undefined;
        const otherRepos = defaultRepo
            ? repos.filter((repo) => repo.path !== defaultRepo.path)
            : repos;

        function startThread(repoPath: string) {
            openThreadDraft({
                context: inputs.context,
                repoPath,
                text: toDraftText(inputs.issue),
                title: `${inputs.issue.identifier} ${inputs.issue.title}`,
            });
        }

        const startControl = defaultRepo
            ? html`
                  <${ViraButton.assign({
                      text: `Start thread in ${defaultRepo.name}`,
                      icon: LucidePlusIcon,
                      buttonSize: ViraSize.Small,
                      buttonEmphasis: ViraEmphasis.Subtle,
                      color: ViraColorVariant.Neutral,
                  })}
                      ${tooltip(
                          `Start a Build thread about ${inputs.issue.identifier} in ${defaultRepo.name}`,
                      )}
                      ${listen('click', () => {
                          startThread(defaultRepo.path);
                      })}
                  ></${ViraButton}>
                  ${otherRepos.length
                      ? html`
                            <${ViraMenuTrigger.assign({})}>
                                <${ViraButton.assign({
                                    icon: chevronDownIcon,
                                    buttonSize: ViraSize.Small,
                                    buttonEmphasis: ViraEmphasis.Subtle,
                                    color: ViraColorVariant.Neutral,
                                })}
                                    slot=${ViraMenuTrigger.slotNames['vira-menu-trigger-trigger']}
                                    aria-label="Start thread in another folder"
                                    ${tooltip('Start thread in another folder')}
                                ></${ViraButton}>
                                ${renderMenuItemEntries(
                                    otherRepos.map((repo) => {
                                        return {
                                            content: repo.name,
                                            onClick() {
                                                startThread(repo.path);
                                            },
                                        };
                                    }),
                                )}
                            </${ViraMenuTrigger}>
                        `
                      : nothing}
              `
            : html`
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
              `;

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
            <div class="row">${startControl}</div>
        `;
    },
});
