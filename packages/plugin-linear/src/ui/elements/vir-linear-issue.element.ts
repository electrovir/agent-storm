import {type AppContext, defineAppElement, formatLocalTime} from '@agent-storm/core/frontend';
import {
    chatMarkdownStyles,
    renderChatMarkdown,
} from '@agent-storm/plugin-build/src/ui/elements/markdown-styles.js';
import {check} from '@augment-vir/assert';
import {extractErrorMessage} from '@augment-vir/common';
import {asyncProp, css, defineElementEvent, html, listen, nothing} from 'element-vir';
import {
    LucideExternalLinkIcon,
    LucideRefreshCwIcon,
    tooltip,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraLink,
    ViraSize,
    ViraTag,
    viraThemeByKeys,
} from 'vira';
import {type LinearIssueSummary, type LinearRelatedIssue} from '../../linear-api.js';
import {linearClient} from '../../util/linear-client.js';
import {toLinearCssColor} from '../../util/linear-color.js';
import {VirLinearIssueList} from './vir-linear-issue-list.element.js';

/**
 * How each of Linear's relation types reads from either end. Linear may add types, which show by
 * their raw name.
 */
const relationLabels: Readonly<
    Record<
        string,
        Readonly<{
            outward: string;
            inward: string;
        }>
    >
> = {
    blocks: {
        outward: 'Blocks',
        inward: 'Blocked by',
    },
    duplicate: {
        outward: 'Duplicate of',
        inward: 'Duplicated by',
    },
    related: {
        outward: 'Related',
        inward: 'Related',
    },
    similar: {
        outward: 'Similar',
        inward: 'Similar',
    },
};

function findRelationLabel(relation: Readonly<LinearRelatedIssue>) {
    const labels = relationLabels[relation.relationType];
    if (!labels) {
        return relation.relationType;
    }
    return relation.isInverse ? labels.inward : labels.outward;
}

/** One Linear issue as its page shows it: details, description, related issues, and comments. */
export const VirLinearIssue = defineAppElement<{
    context: AppContext;
    /** Such as `ENG-123`. */
    identifier: string;
}>()({
    tagName: 'vir-linear-issue',
    events: {
        /** The identifier of a related issue the user opened. */
        issueSelected: defineElementEvent<string>(),
    },
    state() {
        return {
            issue: asyncProp({
                async updateCallback(identifier: string) {
                    return (
                        await linearClient.call('readIssue', {
                            identifier,
                        })
                    ).issue;
                },
            }),
        };
    },
    styles: css`
        ${chatMarkdownStyles}

        :host {
            display: flex;
            flex-direction: column;
            gap: 16px;
            padding: 16px;
            min-width: 0;
        }

        .header {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            gap: 8px;
            font-size: 12px;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .header-actions {
            display: flex;
            flex-grow: 1;
            justify-content: flex-end;
            align-items: center;
            gap: 4px;
        }

        h2 {
            margin: 0;
            font-size: 20px;
            font-weight: 500;
        }

        .tags {
            display: flex;
            flex-wrap: wrap;
            gap: 4px;
        }

        .section-title {
            padding: 0 12px 4px;
            font-size: 12px;
            font-weight: 600;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .section {
            display: flex;
            flex-direction: column;
            margin: 0 -12px;
        }

        .comment {
            display: flex;
            flex-direction: column;
            gap: 4px;
            padding: 8px 12px;
            border: 1px solid ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
            border-radius: 8px;
        }

        .comment-meta {
            font-size: 12px;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .empty,
        .error {
            color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
        }

        .error {
            color: ${viraThemeByKeys.red.foreground.body.foreground.value};
            white-space: pre-wrap;
        }
    `,
    render({inputs, state, dispatch, events}) {
        state.issue.update(inputs.identifier);

        if (state.issue.isError()) {
            return html`
                <span class="error">${extractErrorMessage(state.issue.value)}</span>
            `;
        } else if (!state.issue.isResolved()) {
            return html`
                <span class="empty">Loading ${inputs.identifier}…</span>
            `;
        }
        const issue = state.issue.value;
        if (!issue) {
            return html`
                <span class="empty">No Linear ticket is ${inputs.identifier}.</span>
            `;
        }

        function renderIssues(title: string, issues: ReadonlyArray<Readonly<LinearIssueSummary>>) {
            return issues.length
                ? html`
                      <div class="section">
                          <span class="section-title">${title}</span>
                          <${VirLinearIssueList.assign({
                              issues,
                          })}
                              ${listen(VirLinearIssueList.events.issueSelected, (event) => {
                                  dispatch(
                                      new events.issueSelected({
                                          detail: event.detail,
                                      }),
                                  );
                              })}
                          ></${VirLinearIssueList}>
                      </div>
                  `
                : nothing;
        }

        const relationGroups = Map.groupBy(issue.relations, findRelationLabel);

        return html`
            <div class="header">
                <span>${issue.identifier}</span>
                <${ViraTag.assign({
                    text: issue.state.name,
                    size: ViraSize.Small,
                    emphasis: ViraEmphasis.Subtle,
                    color: ViraColorVariant.Neutral,
                })}
                    style=${css`
                        ${ViraTag.cssVars['vira-tag-border-color'].name}: ${toLinearCssColor(
                            issue.state.color,
                        )};
                    `}
                ></${ViraTag}>
                <span>${issue.priorityLabel}</span>
                <span>${issue.assigneeName || 'Unassigned'}</span>
                <span>
                    ${[
                        issue.teamName,
                        issue.projectName,
                    ]
                        .filter(check.isTruthy)
                        .join(' · ')}
                </span>
                <span class="header-actions">
                    <${ViraButton.assign({
                        icon: LucideRefreshCwIcon,
                        buttonSize: ViraSize.Small,
                        buttonEmphasis: ViraEmphasis.Subtle,
                        color: ViraColorVariant.Neutral,
                    })}
                        ${tooltip('Reload')}
                        ${listen('click', () => {
                            state.issue.forceUpdate(inputs.identifier);
                        })}
                    ></${ViraButton}>
                    <${ViraLink.assign({
                        link: {
                            url: issue.url,
                            newTab: true,
                        },
                    })}>
                        <${ViraButton.assign({
                            icon: LucideExternalLinkIcon,
                            buttonSize: ViraSize.Small,
                            buttonEmphasis: ViraEmphasis.Subtle,
                            color: ViraColorVariant.Neutral,
                        })}
                            ${tooltip('Open in Linear')}
                        ></${ViraButton}>
                    </${ViraLink}>
                </span>
            </div>
            <h2>${issue.title}</h2>
            ${issue.labels.length
                ? html`
                      <div class="tags">
                          ${issue.labels.map((label) => {
                              return html`
                                  <${ViraTag.assign({
                                      text: label.name,
                                      size: ViraSize.Small,
                                      emphasis: ViraEmphasis.Subtle,
                                      color: ViraColorVariant.Neutral,
                                  })}
                                      style=${css`
                                          ${ViraTag.cssVars['vira-tag-border-color']
                                              .name}: ${toLinearCssColor(label.color)};
                                      `}
                                  ></${ViraTag}>
                              `;
                          })}
                      </div>
                  `
                : nothing}
            ${issue.description
                ? renderChatMarkdown({
                      text: issue.description,
                  })
                : html`
                      <span class="empty">No description.</span>
                  `}
            ${renderIssues(
                'Parent',
                issue.parent
                    ? [
                          issue.parent,
                      ]
                    : [],
            )}
            ${renderIssues('Sub-issues', issue.children)}
            ${[
                ...relationGroups,
            ].map(
                ([
                    label,
                    relations,
                ]) => {
                    return renderIssues(
                        label,
                        relations.map((relation) => relation.issue),
                    );
                },
            )}
            ${issue.comments.length
                ? html`
                      <span class="section-title">Comments</span>
                      ${issue.comments.map((comment) => {
                          return html`
                              <div class="comment">
                                  <span class="comment-meta">
                                      ${comment.authorName} ·
                                      ${formatLocalTime(comment.createdAtMs, {
                                          hourCycle: inputs.context.hourCycle,
                                          dateStyle: 'medium',
                                          timeStyle: 'short',
                                      })}
                                  </span>
                                  ${renderChatMarkdown({
                                      text: comment.body,
                                  })}
                              </div>
                          `;
                      })}
                  `
                : nothing}
        `;
    },
});
