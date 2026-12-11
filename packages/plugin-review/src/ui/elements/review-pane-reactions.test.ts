import {type GitHubComment, GitHubReaction, type GitHubReactionGroup} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {getDisplayedReactions} from './review-pane-reactions.js';

const thumbsUp: GitHubReactionGroup = {
    reaction: GitHubReaction.ThumbsUp,
    count: 2,
    viewerHasReacted: false,
    reactors: [
        'alice',
        'bob',
    ],
};

function createComment(reactions: GitHubReactionGroup[]): GitHubComment {
    return {
        id: 'comment',
        author: 'alice',
        authorAvatarUrl: '',
        body: '',
        bodyHtml: '',
        createdAt: '2020-01-01T00:00:00Z',
        url: '',
        reactions,
        viewerCanEdit: false,
    };
}

describe(getDisplayedReactions.name, () => {
    it('returns the same groups without pending toggles', () => {
        assert.deepEquals(
            getDisplayedReactions({
                comment: createComment([thumbsUp]),
                pending: undefined,
            }),
            [thumbsUp],
        );
    });

    it('applies a pending add to an existing group and adds a missing group', () => {
        assert.deepEquals(
            getDisplayedReactions({
                comment: createComment([thumbsUp]),
                pending: {
                    [GitHubReaction.ThumbsUp]: {
                        subjectId: 'comment',
                        reaction: GitHubReaction.ThumbsUp,
                        add: true,
                    },
                    [GitHubReaction.Heart]: {
                        subjectId: 'comment',
                        reaction: GitHubReaction.Heart,
                        add: true,
                    },
                },
            }),
            [
                {
                    ...thumbsUp,
                    count: 3,
                    viewerHasReacted: true,
                },
                {
                    reaction: GitHubReaction.Heart,
                    count: 1,
                    viewerHasReacted: true,
                    reactors: ['you'],
                },
            ],
        );
    });
});
