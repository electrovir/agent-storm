import {check, waitUntil} from '@augment-vir/assert';
import {getObjectTypedEntries, getObjectTypedKeys, type ReadonlyDeep} from '@augment-vir/common';
import {doesPathContain} from '@augment-vir/node';
import {convertDuration, type AnyDuration} from 'date-vir';
import {mkdir, rm, stat} from 'node:fs/promises';
import {dirname, resolve} from 'node:path';
import {
    checkValidShape,
    defineShape,
    parseJsonWithShape,
    recordShape,
    unknownShape,
    type Shape,
} from 'object-shape-tester';
import {hasErrorCode, readFileOrUndefined} from './paths.js';
import {userDataDir} from './user-data-paths.js';

/**
 * The manual-review skill's folder. It holds the skill's {@link manualReviewStatePath}, the folder
 * each PR is reviewed in at `<owner>/<repo>/<PR number>` (made by the Review tab or by
 * `/manual-review here`), and the copies `/manual-review local` makes at `<main checkout's folder
 * name>/<branch>`.
 *
 * @category Internal
 */
export const manualReviewSkillDir = resolve(userDataDir, 'manual-review');

/**
 * Whether `folder` is in a folder a PR is reviewed in, whether `/manual-review here` or the Review
 * tab made it.
 *
 * @category Internal
 */
export function isReviewFolder(folder: string) {
    return doesPathContain({
        potentialParentPath: manualReviewSkillDir,
        potentialChildPath: folder,
    });
}

/**
 * Written by the manual-review skill, keyed by `<owner>/<repo>` then head branch.
 *
 * @category Internal
 */
export const manualReviewStatePath = resolve(manualReviewSkillDir, 'state.json');

/**
 * The prefix the manual-review skill puts on the branch it reviews a PR's head branch on.
 *
 * @category Internal
 */
export const reviewBranchPrefix = 'review__';

/**
 * The skill's state file, `<owner>/<repo>` then head branch. Entries are left unchecked here so a
 * rewrite keeps every field, including ones agent-storm doesn't know about.
 *
 * @category Internal
 */
export const manualReviewFileShape = defineShape(
    recordShape({
        keys: '',
        values: recordShape({
            keys: '',
            values: unknownShape(),
        }),
    }),
);

/** @category Internal */
export type ManualReviewFile = typeof manualReviewFileShape.runtimeType;

function parseManualReviewContents(contents: string | undefined) {
    return contents == undefined ? {} : parseJsonWithShape(contents, manualReviewFileShape);
}

const manualReviewSnapshot: {
    last:
        | {
              readonly statePath: string;
              readonly contents: string | undefined;
              readonly file: ReadonlyDeep<ManualReviewFile>;
              repoEntriesByLowercase?:
                  | Map<string, ReturnType<typeof getObjectTypedEntries<ManualReviewFile>>>
                  | undefined;
          }
        | undefined;
} = {
    last: undefined,
};

/**
 * `{}` when the skill hasn't written the file yet. Throws when it can't be parsed.
 *
 * @category Util
 */
export async function readManualReviewFile(statePath: string) {
    return parseManualReviewContents(await readFileOrUndefined(statePath));
}

/**
 * Reads the file on each call and reuses the parsed snapshot while its contents match.
 *
 * @category Util
 */
export async function readManualReviewFileSnapshot(statePath: string) {
    const contents = await readFileOrUndefined(statePath);
    const previous = manualReviewSnapshot.last;
    if (previous?.statePath === statePath && previous.contents === contents) {
        return previous.file;
    }
    manualReviewSnapshot.last = {
        statePath,
        contents,
        file: parseManualReviewContents(contents),
    };
    return manualReviewSnapshot.last.file;
}

/**
 * Every entry in the file that matches `entryShape`, along with the repo and branch it's recorded
 * under. Set `branchName` to look up that branch across repos. Invalid entries are skipped.
 *
 * @category Util
 */
export function listManualReviewEntries<const EntryShape extends Shape>({
    file,
    entryShape,
    branchName,
}: Readonly<{
    file: Readonly<ManualReviewFile>;
    entryShape: EntryShape;
    branchName?: string | undefined;
}>) {
    /**
     * Pushes straight into one array, instead of building and flattening an array per repo and
     * branch.
     */
    const entries: {
        owner: string;
        repoName: string;
        branchName: string;
        entry: EntryShape['runtimeType'];
    }[] = [];
    getObjectTypedEntries(file).forEach(
        ([
            repoKey,
            branches,
        ]) => {
            if (branchName != undefined && !Object.hasOwn(branches, branchName)) {
                return;
            }
            const repoParts = repoKey.split('/');
            if (!check.isLengthExactly(repoParts, 2)) {
                return;
            }
            const branchNames =
                branchName == undefined
                    ? getObjectTypedKeys(branches)
                    : [
                          branchName,
                      ];
            branchNames.forEach((savedBranchName) => {
                const entry = branches[savedBranchName];
                if (checkValidShape(entry, entryShape)) {
                    entries.push({
                        owner: repoParts[0],
                        repoName: repoParts[1],
                        branchName: savedBranchName,
                        entry,
                    });
                }
            });
        },
    );
    return entries;
}

/**
 * The entry for a PR, found by case-insensitive `<owner>/<repo>` and PR number. Same as
 * {@link listManualReviewEntries} otherwise.
 *
 * @category Util
 */
export function findManualReviewEntry<const EntryShape extends Shape>({
    file,
    entryShape,
    owner,
    repoName,
    number,
}: Readonly<{
    file: Readonly<ManualReviewFile>;
    entryShape: EntryShape;
    owner: string;
    repoName: string;
    number: number;
}>) {
    const targetRepoKey = `${owner}/${repoName}`.toLowerCase();
    const snapshot =
        manualReviewSnapshot.last?.file === file ? manualReviewSnapshot.last : undefined;
    if (snapshot) {
        snapshot.repoEntriesByLowercase ||= Map.groupBy(getObjectTypedEntries(file), ([key]) => {
            return key.toLowerCase();
        });
    }
    const repoEntriesByLowercase = snapshot?.repoEntriesByLowercase;
    for (const [
        repoKey,
        branches,
    ] of repoEntriesByLowercase
        ? repoEntriesByLowercase.get(targetRepoKey) || []
        : getObjectTypedEntries(file)) {
        if (!repoEntriesByLowercase && repoKey.toLowerCase() !== targetRepoKey) {
            continue;
        }
        const repoParts = repoKey.split('/');
        if (!check.isLengthExactly(repoParts, 2)) {
            continue;
        }
        for (const branchName of getObjectTypedKeys(branches)) {
            const entry = branches[branchName];
            if (checkValidShape(entry, entryShape) && entry.prNumber === number) {
                return {
                    owner: repoParts[0],
                    repoName: repoParts[1],
                    branchName,
                    entry,
                };
            }
        }
    }
    return undefined;
}

/** As old as the skill's `review-state.ts` lets a lock get before it takes the lock over. */
const staleLockAge: AnyDuration = {
    seconds: 10,
};

/**
 * Takes the same lock directory the skill's `review-state.ts` takes, since both rewrite the whole
 * file. False while another process holds it.
 */
async function tryTakeLock(lockPath: string) {
    try {
        await mkdir(lockPath);
        return true;
    } catch (error) {
        if (!hasErrorCode(error, 'EEXIST')) {
            throw error;
        }
    }
    const lockMtime = (await stat(lockPath).catch(() => undefined))?.mtimeMs;
    if (
        lockMtime != undefined &&
        Date.now() - lockMtime >
            convertDuration(staleLockAge, {
                milliseconds: true,
            }).milliseconds
    ) {
        await rm(lockPath, {
            recursive: true,
            force: true,
        });
    }
    return false;
}

/**
 * Runs `callback` while holding the lock the skill's `review-state.ts` takes before rewriting its
 * state file, so neither side's rewrite drops the other's.
 *
 * @category Util
 */
export async function withManualReviewStateLock<T>({
    statePath,
    callback,
}: Readonly<{
    statePath: string;
    callback: () => Promise<T>;
}>) {
    const lockPath = `${statePath}.lock`;
    await mkdir(dirname(lockPath), {
        recursive: true,
    });
    await waitUntil.isTrue(
        async () => await tryTakeLock(lockPath),
        {
            interval: {
                milliseconds: 25,
            },
            timeout: {
                seconds: 5,
            },
        },
        `Timed out waiting for another process to release ${lockPath}.`,
    );
    try {
        return await callback();
    } finally {
        await rm(lockPath, {
            recursive: true,
            force: true,
        });
    }
}
