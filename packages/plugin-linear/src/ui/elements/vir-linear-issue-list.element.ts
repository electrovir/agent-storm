import {defineAppElement} from '@agent-storm/core/frontend';
import {css, defineElementEvent, html, listen} from 'element-vir';
import {viraThemeByKeys} from 'vira';
import {type LinearIssueSummary} from '../../linear-api.js';
import {toLinearCssColor} from '../../util/linear-color.js';

/** Issues as rows, as Linear lists them. Clicking a row selects its issue. */
export const VirLinearIssueList = defineAppElement<{
    issues: ReadonlyArray<Readonly<LinearIssueSummary>>;
}>()({
    tagName: 'vir-linear-issue-list',
    events: {
        /** The selected issue's identifier. */
        issueSelected: defineElementEvent<string>(),
    },
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
        }

        .issue {
            display: flex;
            align-items: center;
            gap: 8px;
            padding: 6px 12px;
            border: none;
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

        .identifier,
        .assignee {
            flex-shrink: 0;
            font-size: 12px;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .identifier {
            min-width: 64px;
        }

        .state {
            flex-shrink: 0;
            width: 10px;
            height: 10px;
            border: 2px solid;
            border-radius: 50%;
        }

        .title {
            flex-grow: 1;
            min-width: 0;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
    `,
    render({inputs, dispatch, events}) {
        return inputs.issues.map((issue) => {
            return html`
                <button
                    class="issue"
                    ${listen('click', () => {
                        dispatch(
                            new events.issueSelected({
                                detail: issue.identifier,
                            }),
                        );
                    })}
                >
                    <span class="identifier">${issue.identifier}</span>
                    <span
                        class="state"
                        style=${css`
                            border-color: ${toLinearCssColor(issue.state.color)};
                        `}
                    ></span>
                    <span class="title">${issue.title}</span>
                    <span class="assignee">${issue.assigneeName || ''}</span>
                </button>
            `;
        });
    },
});
