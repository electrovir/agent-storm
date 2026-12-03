// cspell:word unstarted
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {LinearPriority, LinearPullRequestStatus, LinearStateType} from '../linear-api.js';
import {type RawIssueRow, toIssueRow} from './linear-issue-rows.js';

const baseRawRow: RawIssueRow = {
    id: 'issue-id',
    identifier: 'ENG-1',
    title: 'A title',
    url: 'https://linear.app/example/issue/ENG-1',
    priority: LinearPriority.High,
    estimate: undefined,
    dueDate: undefined,
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-02T00:00:00.000Z',
    state: {
        id: 'state-id',
        name: 'Todo',
        color: '#000000',
        type: 'unstarted',
        position: 0,
    },
    assignee: undefined,
    labels: {
        nodes: [],
    },
    project: undefined,
    team: {
        id: 'team-id',
        key: 'ENG',
        name: 'Engineering',
    },
    cycle: undefined,
    parent: undefined,
    children: {
        nodes: [],
    },
    attachments: {
        nodes: [],
    },
};

function toAttachment({
    url = 'https://github.com/example/repo/pull/5',
    sourceType = 'github',
    metadata = {
        number: 5,
    },
}: Readonly<{
    url?: string;
    sourceType?: string;
    metadata?: unknown;
}>): RawIssueRow['attachments']['nodes'][number] {
    return {
        url,
        title: 'A pull request',
        sourceType,
        metadata,
    };
}

function readPullRequestStatuses(attachments: RawIssueRow['attachments']['nodes']) {
    return toIssueRow({
        ...baseRawRow,
        attachments: {
            nodes: attachments,
        },
    }).pullRequests.map((pullRequest) => pullRequest.status);
}

describe(toIssueRow.name, () => {
    it('picks the pull request status by precedence', () => {
        assert.deepEquals(
            readPullRequestStatuses([
                toAttachment({
                    metadata: {
                        number: 1,
                        mergedAt: '2024-01-01',
                        closedAt: '2024-01-01',
                        draft: true,
                    },
                }),
                toAttachment({
                    metadata: {
                        number: 2,
                        closedAt: '2024-01-01',
                        draft: true,
                    },
                }),
                toAttachment({
                    metadata: {
                        number: 3,
                        draft: true,
                    },
                }),
                toAttachment({}),
            ]),
            [
                LinearPullRequestStatus.Merged,
                LinearPullRequestStatus.Closed,
                LinearPullRequestStatus.Draft,
                LinearPullRequestStatus.Open,
            ],
        );
    });

    it('drops attachments that are not GitHub pull requests', () => {
        assert.deepEquals(
            readPullRequestStatuses([
                toAttachment({
                    sourceType: 'slack',
                }),
                toAttachment({
                    url: 'https://github.com/example/repo/issues/5',
                }),
                toAttachment({
                    metadata: 'not metadata',
                }),
            ]),
            [],
        );
    });

    it('falls back for an unknown priority and state type, and counts closed sub-issues', () => {
        const row = toIssueRow({
            ...baseRawRow,
            priority: 99,
            state: {
                ...baseRawRow.state,
                type: 'unheard-of',
            },
            children: {
                nodes: [
                    {
                        state: {
                            type: 'completed',
                        },
                    },
                    {
                        state: {
                            type: 'canceled',
                        },
                    },
                    {
                        state: {
                            type: 'started',
                        },
                    },
                ],
            },
        });

        assert.deepEquals(
            {
                priority: row.priority,
                stateType: row.state.type,
                subIssueCount: row.subIssueCount,
                closedSubIssueCount: row.closedSubIssueCount,
            },
            {
                priority: LinearPriority.None,
                stateType: LinearStateType.Unstarted,
                subIssueCount: 3,
                closedSubIssueCount: 2,
            },
        );
    });
});
