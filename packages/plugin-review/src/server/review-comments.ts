import {type ReviewComment} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {
    getObjectTypedEntries,
    getObjectTypedValues,
    getOrSetFromMap,
    type SelectFrom,
} from '@augment-vir/common';
import {
    listManualReviewEntries,
    manualReviewStatePath,
    normalizePath,
    readManualReviewFile,
    readManualReviewFileSnapshot,
    reviewBranchPrefix,
    tryGit,
    withManualReviewStateLock,
    writeFileAtomically,
    type ManualReviewFile,
} from 'agent-storm-util';
import {randomUUID} from 'node:crypto';
import {realpath} from 'node:fs/promises';
import {isAbsolute, parse, resolve} from 'node:path';
import {checkValidShape, defineShape, optionalShape, unknownShape} from 'object-shape-tester';
import {isSafeBranchName} from './branch-name.js';
import {
    findExactManualReviewEntry,
    manualReviewEntryShape,
    type ListedManualReviewEntry,
} from './manual-review-state.js';
import {readReviewHost} from './review-host.js';

export type ReviewCheckout = Readonly<{
    branch: string;
    gitDir: string;
    pathToRoot?: string | undefined;
}>;

const stateEntryShape = defineShape({});

const stateEntryWithCommentsShape = defineShape({
    comments: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
});

type BranchesWithComments = Map<string, ReturnType<typeof listRecordedCheckouts> | undefined>;

const commentBranchesByState = new WeakMap<Readonly<ManualReviewFile>, BranchesWithComments>();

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

function listRecordedCheckouts({
    state,
    branch,
    indexByPath,
}: Readonly<{
    state: Readonly<ManualReviewFile>;
    branch: string;
    indexByPath: boolean;
}>) {
    const reviews = listManualReviewEntries({
        file: state,
        entryShape: manualReviewEntryShape,
        branchName: branch,
    }).filter(({entry}) => {
        return !!entry.folder;
    });
    if (!indexByPath) {
        return reviews;
    }
    const byPath = new Map<string, ListedManualReviewEntry>();
    for (const review of reviews) {
        const folder = review.entry.folder;
        if (!folder) {
            continue;
        }
        const usesCurrentDrive = process.platform === 'win32' && parse(folder).root.length === 1;
        /**
         * A relative or drive-less folder can resolve differently later, so match the list on each
         * lookup instead.
         */
        if (!isAbsolute(folder) || usesCurrentDrive) {
            return reviews;
        }
        const path = normalizePath(folder);
        if (!byPath.has(path)) {
            byPath.set(path, review);
        }
    }
    return byPath;
}

async function readCheckoutRoot({
    folder,
    pathToRoot,
}: Readonly<{
    folder: string;
    pathToRoot: string | undefined;
}>) {
    if (pathToRoot != undefined) {
        /** Git reports the relative path from the physical working directory. */
        const physicalFolder = await realpath(folder).catch(() => undefined);
        if (physicalFolder) {
            return resolve(physicalFolder, pathToRoot);
        }
    }
    /** A trailing space can be part of the path. */
    return (
        await tryGit(folder, [
            'rev-parse',
            '--show-toplevel',
        ])
    )?.replace(process.platform === 'win32' ? /\r?\n$/ : /\n$/, '');
}

/**
 * The skill's state entry for the review the folder holds: the entry recorded for this checkout
 * when there is one, otherwise the one its `origin` repo and head branch name, which is where the
 * skill records a review it hasn't started yet.
 */
async function resolveEntryKey({
    folder,
    state,
    branchesWithComments,
    checkoutRead,
}: Readonly<{
    folder: string;
    state: Readonly<ManualReviewFile>;
    branchesWithComments?: BranchesWithComments | undefined;
    checkoutRead?: Promise<ReviewCheckout | undefined> | undefined;
}>) {
    const checkout = checkoutRead ? await checkoutRead : undefined;
    const branch = checkoutRead
        ? checkout?.branch.trim()
        : await readReviewHost().getCurrentBranch(folder);
    const headBranch = branch?.startsWith(reviewBranchPrefix)
        ? branch.slice(reviewBranchPrefix.length)
        : branch;
    if (
        !headBranch ||
        branch === 'HEAD' ||
        !isSafeBranchName(headBranch) ||
        branchesWithComments?.has(headBranch) === false
    ) {
        return undefined;
    }
    const cachedReviews = branchesWithComments?.get(headBranch);
    const recordedReviews =
        cachedReviews ||
        listRecordedCheckouts({
            state,
            branch: headBranch,
            indexByPath: !!branchesWithComments,
        });
    if (!cachedReviews) {
        branchesWithComments?.set(headBranch, recordedReviews);
    }
    const checkoutCount =
        recordedReviews instanceof Map ? recordedReviews.size : recordedReviews.length;
    const topLevel = checkoutCount
        ? await readCheckoutRoot({
              folder,
              pathToRoot: checkout?.pathToRoot,
          })
        : undefined;
    /** Git prints `/` separators even on Windows, where Node's paths use `\\`. */
    const checkoutRoot = topLevel && normalizePath(topLevel);
    const recorded =
        checkoutRoot &&
        (recordedReviews instanceof Map
            ? recordedReviews.get(checkoutRoot)
            : recordedReviews.find(({entry}) => {
                  return !!entry.folder && normalizePath(entry.folder) === checkoutRoot;
              }));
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
            const key = await resolveEntryKey({
                folder,
                state,
            });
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
    checkoutRead,
}: Readonly<{
    folder: string;
    /** Defaults to the skill's own state file. */
    statePath?: string | undefined;
    checkoutRead?: Promise<ReviewCheckout | undefined> | undefined;
}>) {
    const state = await readManualReviewFileSnapshot(statePath || manualReviewStatePath);
    const branchesWithComments = getOrSetFromMap(commentBranchesByState, state, () => {
        const commentedBranches: BranchesWithComments = new Map();
        getObjectTypedValues(state).forEach((branches) => {
            getObjectTypedEntries(branches).forEach(
                ([
                    branch,
                    entry,
                ]) => {
                    if (
                        checkValidShape(entry, stateEntryWithCommentsShape) &&
                        check.isArray(entry.comments) &&
                        entry.comments.length
                    ) {
                        commentedBranches.set(branch, undefined);
                    }
                },
            );
        });
        return commentedBranches;
    });
    if (!branchesWithComments.size) {
        return [];
    }
    const key = await resolveEntryKey({
        folder,
        state,
        branchesWithComments,
        checkoutRead,
    });
    if (!key) {
        return [];
    }
    const comments = findExactManualReviewEntry(state, key)?.comments || [];
    return comments.map((comment) => {
        return {
            ...comment,
        };
    });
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
