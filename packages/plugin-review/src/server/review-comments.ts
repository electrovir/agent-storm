import {type ReviewComment} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {getObjectTypedValues, type SelectFrom} from '@augment-vir/common';
import {
    listManualReviewEntries,
    manualReviewStatePath,
    normalizePath,
    readManualReviewFile,
    reviewBranchPrefix,
    tryGit,
    withManualReviewStateLock,
    writeFileAtomically,
    type ManualReviewFile,
} from 'agent-storm-util';
import {randomUUID} from 'node:crypto';
import {checkValidShape, defineShape, optionalShape, unknownShape} from 'object-shape-tester';
import {isSafeBranchName} from './branch-name.js';
import {manualReviewEntryShape} from './manual-review-state.js';
import {readReviewHost} from './review-host.js';

const stateEntryShape = defineShape({});

const stateEntryWithCommentsShape = defineShape({
    comments: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
});

function getEntry({
    state,
    repo,
    branch,
}: Readonly<{
    state: Readonly<ManualReviewFile>;
    repo: string;
    branch: string;
}>) {
    const entry = state[repo]?.[branch];
    return checkValidShape(entry, stateEntryShape) ? entry : undefined;
}

function getEntryComments(entry: unknown) {
    return (checkValidShape(entry, manualReviewEntryShape) && entry.comments) || [];
}

/**
 * The skill's state entry for the review the folder holds: the entry recorded for this checkout
 * when there is one, otherwise the one its `origin` repo and head branch name, which is where the
 * skill records a review it hasn't started yet.
 */
async function resolveEntryKey(folder: string, state: Readonly<ManualReviewFile>) {
    const branch = await readReviewHost().getCurrentBranch(folder);
    const headBranch = branch?.startsWith(reviewBranchPrefix)
        ? branch.slice(reviewBranchPrefix.length)
        : branch;
    if (!headBranch || !isSafeBranchName(headBranch)) {
        return undefined;
    }
    const recordedReviews = listManualReviewEntries({
        file: state,
        entryShape: manualReviewEntryShape,
        branchName: headBranch,
    }).filter(({entry}) => {
        return !!entry.folder;
    });
    /** Not `.trim()`, which would strip whitespace that is part of the path. */
    const topLevel = recordedReviews.length
        ? (
              await tryGit(folder, [
                  'rev-parse',
                  '--show-toplevel',
              ])
          )?.replace(process.platform === 'win32' ? /\r?\n$/ : /\n$/, '')
        : undefined;
    /** Git prints `/` separators even on Windows, where Node's paths use `\\`. */
    const checkoutRoot = topLevel && normalizePath(topLevel);
    const recorded =
        checkoutRoot &&
        recordedReviews.find(({entry}) => {
            return !!entry.folder && normalizePath(entry.folder) === checkoutRoot;
        });
    if (recorded) {
        return {
            repo: `${recorded.owner}/${recorded.repoName}`,
            branch: headBranch,
        };
    }
    const slug = await readReviewHost().getRepoSlug(folder);
    return slug
        ? {
              repo: `${slug.owner}/${slug.name}`,
              branch: headBranch,
          }
        : undefined;
}

async function updateEntryComments({
    folder,
    statePath,
    update,
}: Readonly<{
    folder: string;
    statePath: string;
    update: (comments: ReadonlyArray<ReviewComment>) => ReviewComment[];
}>) {
    return await withManualReviewStateLock({
        statePath,
        async callback() {
            const state = await readManualReviewFile(statePath);
            const key = await resolveEntryKey(folder, state);
            if (!key) {
                throw new Error(`Cannot tell which review ${folder} holds: it is not on a branch.`);
            }
            const entry = getEntry({
                state,
                repo: key.repo,
                branch: key.branch,
            });
            const comments = update(getEntryComments(entry));
            await writeFileAtomically({
                path: statePath,
                contents: `${JSON.stringify(
                    {
                        ...state,
                        [key.repo]: {
                            ...state[key.repo],
                            [key.branch]: {
                                ...entry,
                                comments,
                            },
                        },
                    },
                    undefined,
                    4,
                )}\n`,
            });
            return comments;
        },
    });
}

/**
 * Comments the reviewer wrote in the diff pane for the review the folder holds, stored in the
 * manual-review skill's state file so its verdict commands post them alongside the code markers.
 */
export async function readReviewComments({
    folder,
    statePath,
}: Readonly<{
    folder: string;
    /** Defaults to the skill's own state file. */
    statePath?: string | undefined;
}>) {
    const state = await readManualReviewFile(statePath || manualReviewStatePath);
    const hasSavedComments = getObjectTypedValues(state).some((branches) => {
        return getObjectTypedValues(branches).some((entry) => {
            return (
                checkValidShape(entry, stateEntryWithCommentsShape) &&
                check.isArray(entry.comments) &&
                !!entry.comments.length
            );
        });
    });
    if (!hasSavedComments) {
        return [];
    }
    const key = await resolveEntryKey(folder, state);
    return key
        ? getEntryComments(
              getEntry({
                  state,
                  repo: key.repo,
                  branch: key.branch,
              }),
          )
        : [];
}

/** Answers with the review's comments after the change. */
export async function addReviewComment({
    folder,
    statePath,
    path,
    line,
    body,
}: Readonly<
    Omit<ReviewComment, 'id'> & {
        folder: string;
        /** Defaults to the skill's own state file. */
        statePath?: string | undefined;
    }
>) {
    return await updateEntryComments({
        folder,
        statePath: statePath || manualReviewStatePath,
        update(comments) {
            return [
                ...comments,
                {
                    id: randomUUID(),
                    path,
                    line,
                    body,
                },
            ];
        },
    });
}

/** Answers with the review's comments after the change. */
export async function updateReviewComment({
    folder,
    statePath,
    id,
    body,
}: Readonly<
    SelectFrom<ReviewComment, {id: true; body: true}> & {
        folder: string;
        /** Defaults to the skill's own state file. */
        statePath?: string | undefined;
    }
>) {
    return await updateEntryComments({
        folder,
        statePath: statePath || manualReviewStatePath,
        update(comments) {
            return comments.map((comment) => {
                return comment.id === id
                    ? {
                          ...comment,
                          body,
                      }
                    : comment;
            });
        },
    });
}

/** Answers with the review's comments after the change. */
export async function deleteReviewComment({
    folder,
    statePath,
    id,
}: Readonly<{
    folder: string;
    /** Defaults to the skill's own state file. */
    statePath?: string | undefined;
    id: string;
}>) {
    return await updateEntryComments({
        folder,
        statePath: statePath || manualReviewStatePath,
        update(comments) {
            return comments.filter((comment) => comment.id !== id);
        },
    });
}
