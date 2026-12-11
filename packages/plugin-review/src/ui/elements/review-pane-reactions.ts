import {
    type GitHubComment,
    type GitHubReaction,
    type GitHubReactionGroup,
    type PluginCallRequest,
} from '@agent-storm/common';
import {
    getObjectTypedEntries,
    getOrSetFromMap,
    type PartialWithUndefined,
} from '@augment-vir/common';
import {type reviewApi} from '../../review-api.js';
import {allReactions} from '../../util/github-reactions.js';

export type ReactionRequest = Readonly<PluginCallRequest<typeof reviewApi, 'setGitHubReaction'>>;

/** Reaction toggles on one comment that the UI already shows but GitHub may not have yet. */
export type PendingReactions = PartialWithUndefined<Record<GitHubReaction, ReactionRequest>>;

/** A failed reaction toggle, shown under its comment. */
export type ReactionError = {
    commentId: string;
    message: string;
};

export function hasViewerReacted({
    comment,
    reaction,
    pending,
}: Readonly<{
    comment: Readonly<GitHubComment>;
    reaction: GitHubReaction;
    pending: Readonly<PendingReactions> | undefined;
}>) {
    return (
        pending?.[reaction]?.add ??
        comment.reactions.some((group) => group.reaction === reaction && group.viewerHasReacted)
    );
}

const emptyReactionGroups: ReadonlyArray<Readonly<GitHubReactionGroup>> = Object.freeze([]);
const displayReactionsByList = new WeakMap<
    ReadonlyArray<Readonly<GitHubReactionGroup>>,
    ReadonlyArray<Readonly<GitHubReactionGroup>>
>();

function buildDisplayedReactionGroups(
    reactions: ReadonlyArray<Readonly<GitHubReactionGroup>>,
    pending: Readonly<PendingReactions> | undefined,
) {
    const existingGroups = (
        pending
            ? reactions.map((group) => {
                  const viewerHasReacted = pending[group.reaction]?.add ?? group.viewerHasReacted;
                  return {
                      ...group,
                      viewerHasReacted,
                      count:
                          group.count + Number(viewerHasReacted) - Number(group.viewerHasReacted),
                  };
              })
            : reactions
    ).filter((group) => group.count > 0);
    const addedGroups =
        pending &&
        getObjectTypedEntries(pending)
            .filter(
                ([
                    reaction,
                    request,
                ]) => {
                    return request?.add && !reactions.some((group) => group.reaction === reaction);
                },
            )
            .map(([reaction]) => {
                return {
                    reaction,
                    count: 1,
                    viewerHasReacted: true,
                    reactors: [
                        'you',
                    ],
                };
            });
    return (addedGroups?.length ? existingGroups.concat(addedGroups) : existingGroups).toSorted(
        (first, second) => {
            return allReactions.indexOf(first.reaction) - allReactions.indexOf(second.reaction);
        },
    );
}

/** The comment's reaction groups with queued toggles applied. */
export function getDisplayedReactions({
    comment,
    pending,
}: Readonly<{
    comment: Readonly<GitHubComment>;
    pending: Readonly<PendingReactions> | undefined;
}>) {
    if (pending) {
        return buildDisplayedReactionGroups(comment.reactions, pending);
    }
    return comment.reactions.length
        ? getOrSetFromMap(displayReactionsByList, comment.reactions, () => {
              return buildDisplayedReactionGroups(comment.reactions, undefined);
          })
        : emptyReactionGroups;
}
