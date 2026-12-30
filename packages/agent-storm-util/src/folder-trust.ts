import {check} from '@augment-vir/assert';
import {mapObjectValues, PromiseQueue} from '@augment-vir/common';
import {doesPathContain} from '@augment-vir/node';
import {dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {defineShape, optionalShape, parseJsonWithShape} from 'object-shape-tester';
import {
    findManualReviewEntry,
    isReviewFolder,
    manualReviewSkillDir,
    manualReviewStatePath,
    readManualReviewFileSnapshot,
} from './manual-review-file.js';
import {normalizePath, readFileOrUndefined} from './paths.js';
import {userDataDir} from './user-data-paths.js';
import {writeFileAtomically} from './write-file-atomically.js';

/**
 * The folders an admin trusted. Read from disk on each lookup so the server and each running plugin
 * bundle see saved trust changes.
 *
 * @category Internal
 */
export const trustedFoldersPath = resolve(userDataDir, 'trusted-folders.json');

const trustedFoldersShape = defineShape({
    folders: [
        '',
    ],
    /** Folders an admin refused to trust, so Agent Storm stops asking to trust them. */
    refusedFolders: optionalShape([
        '',
    ]),
});

/**
 * Output of {@link readFolderTrustLists}.
 *
 * @category Internal
 */
export type FolderTrustLists = {
    readonly [ListName in keyof typeof trustedFoldersShape.runtimeType]-?: ReadonlyArray<string>;
};

const emptyFolderTrustLists: FolderTrustLists = Object.freeze({
    folders: Object.freeze([]),
    refusedFolders: Object.freeze([]),
});

const trustedFoldersCache: {
    snapshot: Readonly<{contents: string; lists: FolderTrustLists}> | undefined;
} = {
    snapshot: undefined,
};
const trustWrites = new PromiseQueue();
const indexedTrustPaths = new WeakMap<
    ReadonlyArray<string>,
    Readonly<{paths: ReadonlySet<string>; shortestPathLength: number}>
>();

function createTrustPathList(paths: ReadonlyArray<string>) {
    const list = Object.freeze(paths);
    /** `doesPathContain` folds case on Windows, so exact ancestor matches only work on POSIX. */
    if (
        sep === '/' &&
        list.length > 1 &&
        list.every((path) => isAbsolute(path) && path === resolve(path))
    ) {
        indexedTrustPaths.set(list, {
            paths: new Set(list),
            shortestPathLength: list.reduce((shortest, path) => {
                return Math.min(shortest, path.length);
            }, Infinity),
        });
    }
    return list;
}

/**
 * Reads trusted and refused folders from the same version of the trust file. The lists are
 * immutable and may be reused across reads while the file contents match.
 *
 * @category Util
 */
export async function readFolderTrustLists() {
    const contents = await readFileOrUndefined(trustedFoldersPath);
    if (contents == undefined) {
        trustedFoldersCache.snapshot = undefined;
        return emptyFolderTrustLists;
    }
    if (trustedFoldersCache.snapshot?.contents !== contents) {
        const parsed = parseJsonWithShape(contents, trustedFoldersShape);
        trustedFoldersCache.snapshot = {
            contents,
            lists: Object.freeze({
                folders: createTrustPathList(parsed.folders),
                refusedFolders: parsed.refusedFolders
                    ? createTrustPathList(parsed.refusedFolders)
                    : emptyFolderTrustLists.refusedFolders,
            }),
        };
    }
    return trustedFoldersCache.snapshot.lists;
}

/**
 * Every folder an admin trusted, each of which also trusts every folder beneath it.
 *
 * @category Util
 */
export async function readTrustedFolders() {
    return (await readFolderTrustLists()).folders.slice();
}

/**
 * Every folder an admin refused to trust, each of which also covers every folder beneath it. A
 * refusal only stops Agent Storm from asking to trust the folder: an untrusted folder's code never
 * runs either way.
 *
 * @category Util
 */
export async function readRefusedFolders() {
    return (await readFolderTrustLists()).refusedFolders.slice();
}

/**
 * The trusted folder that covers `folder`: `folder` itself or its nearest trusted parent.
 * `undefined` when none does.
 *
 * @category Util
 */
export function findTrustingFolder({
    folder,
    trustedFolders,
}: Readonly<{
    folder: string;
    trustedFolders: ReadonlyArray<string>;
}>) {
    if (!trustedFolders.length) {
        return undefined;
    }
    const normalizedFolder = normalizePath(folder);
    const index = indexedTrustPaths.get(trustedFolders);
    if (index) {
        let candidate = normalizedFolder;
        while (candidate.length >= index.shortestPathLength) {
            if (index.paths.has(candidate)) {
                return candidate;
            }
            const parent = dirname(candidate);
            if (parent === candidate) {
                break;
            }
            candidate = parent;
        }
        return undefined;
    }
    return trustedFolders.reduce<string | undefined>((nearest, trustedFolder) => {
        if (nearest != undefined && trustedFolder.length <= nearest.length) {
            return nearest;
        }
        return trustedFolder === normalizedFolder ||
            doesPathContain({
                potentialParentPath: trustedFolder,
                potentialChildPath: normalizedFolder,
            })
            ? trustedFolder
            : nearest;
    }, undefined);
}

/**
 * The refused folder that covers `folder`, as {@link findTrustingFolder} finds it. `undefined` when
 * `folder` is trusted, since a trust wins over a refusal.
 *
 * @category Util
 */
export function findFolderRefusal({
    folder,
    trustedFolder,
    refusedFolders,
}: Readonly<{
    folder: string;
    trustedFolder: string | undefined;
    refusedFolders: ReadonlyArray<string>;
}>) {
    return trustedFolder
        ? undefined
        : findTrustingFolder({
              folder,
              trustedFolders: refusedFolders,
          });
}

/** The fields of a manual review's state entry that decide whether its review copy is trusted. */
const reviewTrustEntryShape = defineShape({
    prNumber: 0,
    author: optionalShape(''),
    originFolder: optionalShape(''),
});

/**
 * The PR whose review copy holds `folder`. `undefined` when `folder` isn't in a review copy.
 *
 * @category Util
 */
export function parseReviewFolder(folder: string) {
    return isReviewFolder(folder) ? parseContainedReviewFolder(folder) : undefined;
}

function parseContainedReviewFolder(folder: string) {
    const pathParts = relative(manualReviewSkillDir, normalizePath(folder)).split(sep);
    if (!check.isLengthAtLeast(pathParts, 3) || !/^\d+$/.test(pathParts[2])) {
        return undefined;
    }
    return {
        owner: pathParts[0],
        repoName: pathParts[1],
        number: Number(pathParts[2]),
    };
}

/**
 * Same as {@link findTrustingFolder}, except that a PR's review copy is trusted only through
 * {@link readReviewTrust}: its PR's repo or owner (or the folder the review was started from) and
 * its PR's author must both be trusted. A trusted folder above the review copies never covers them,
 * since their code comes from whoever opened the PR. Resolves to the review copy's own folder when
 * it's trusted.
 *
 * @category Util
 */
export async function findFolderTrust({
    folder,
    trustedFolders,
    readReviewFile = readManualReviewFileSnapshot,
    readReviewSources,
}: Readonly<{
    folder: string;
    trustedFolders: ReadonlyArray<string>;
    readReviewFile?: typeof readManualReviewFileSnapshot | undefined;
    readReviewSources?: typeof readTrustedReviewSources | undefined;
}>) {
    if (!isReviewFolder(folder)) {
        return findTrustingFolder({
            folder,
            trustedFolders,
        });
    }
    const pullRequest = parseContainedReviewFolder(folder);
    if (!pullRequest) {
        return undefined;
    }
    const review = findManualReviewEntry({
        ...pullRequest,
        file: await readReviewFile(manualReviewStatePath),
        entryShape: reviewTrustEntryShape,
    });
    if (!review) {
        return undefined;
    }
    const trust = await readReviewTrust({
        owner: pullRequest.owner,
        repoName: pullRequest.repoName,
        author: review.entry.author || '',
        originFolder: review.entry.originFolder,
        trustedFolders,
        readReviewSources,
    });
    return trust.isSourceTrusted && trust.isAuthorTrusted
        ? join(
              manualReviewSkillDir,
              pullRequest.owner,
              pullRequest.repoName,
              String(pullRequest.number),
          )
        : undefined;
}

/**
 * Whether Agent Storm may run code from `folder`: its AI threads with their hooks and MCP servers,
 * its settings files, its bots, and its Git hooks and filters.
 *
 * @category Util
 */
export async function isFolderTrusted(folder: string) {
    return !!(await findFolderTrust({
        folder,
        trustedFolders: (await readFolderTrustLists()).folders,
    }));
}

/**
 * Same as {@link isFolderTrusted} but throws when the folder isn't trusted.
 *
 * @category Util
 */
export async function assertFolderTrusted(folder: string) {
    if (!(await isFolderTrusted(folder))) {
        throw new Error(`Trust ${folder} first. Until then, Agent Storm won't run its code.`);
    }
}

/**
 * Trusts `folder` and every folder beneath it, or forgets that. Either one also forgets a refusal
 * of `folder`. Forgetting only removes `folder`'s own entry, so a trusted parent still covers it.
 * Throws for a manual review copy, whose trust comes from its PR's source and author instead.
 *
 * @category Util
 */
export async function saveFolderTrust({
    folder,
    isTrusted,
}: Readonly<{
    folder: string;
    isTrusted: boolean;
}>) {
    if (isTrusted && isReviewFolder(folder)) {
        throw new Error(
            `${folder} is a manual review copy. Trust its PR's repo and author instead.`,
        );
    }
    await saveFolderTrustLists({
        folder,
        savedList: isTrusted ? 'folders' : undefined,
    });
}

/**
 * Refuses to trust `folder` and every folder beneath it, so Agent Storm stops asking to trust them.
 * Also forgets `folder`'s own trust. Forget the refusal with {@link saveFolderTrust}.
 *
 * @category Util
 */
export async function refuseFolderTrust(folder: string) {
    await saveFolderTrustLists({
        folder,
        savedList: 'refusedFolders',
    });
}

/** Removes `folder` from every list, then adds it to `savedList`. */
async function saveFolderTrustLists({
    folder,
    savedList,
}: Readonly<{
    folder: string;
    savedList: keyof FolderTrustLists | undefined;
}>) {
    const normalizedFolder = normalizePath(folder);
    await trustWrites.add(async () => {
        await writeFileAtomically({
            path: trustedFoldersPath,
            contents: JSON.stringify(
                mapObjectValues(await readFolderTrustLists(), (listName, folders) => {
                    const otherFolders = folders.filter(
                        (listedFolder) => listedFolder !== normalizedFolder,
                    );
                    return listName === savedList
                        ? [
                              ...otherFolders,
                              normalizedFolder,
                          ]
                        : otherFolders;
                }),
                undefined,
                4,
            ),
        });
    });
}

/**
 * The repos, owners, and PR authors an admin trusted, each stored lowercase.
 *
 * @category Internal
 */
export const trustedReviewSourcesPath = resolve(userDataDir, 'trusted-review-sources.json');

const trustedReviewSourcesShape = defineShape({
    /** Repos, as `<owner>/<repo>`. */
    repo: [
        '',
    ],
    /** Users or orgs, trusting every one of their repos. */
    owner: [
        '',
    ],
    /** Users who open PRs. */
    author: [
        '',
    ],
});

/** @category Internal */
export type TrustedReviewSources = typeof trustedReviewSourcesShape.runtimeType;

/**
 * What an admin can trust a PR by. Its code only runs once its source (its repo or that repo's
 * owner) and its author are both trusted.
 *
 * @category Internal
 */
export type ReviewTrustKey = keyof TrustedReviewSources;

const trustedReviewSourcesCache: {
    snapshot: Readonly<{contents: string; sources: Readonly<TrustedReviewSources>}> | undefined;
} = {
    snapshot: undefined,
};

/**
 * Every repo, owner, and PR author an admin trusted. Nothing is trusted until an admin trusts it,
 * not even the current user.
 *
 * @category Util
 */
export async function readTrustedReviewSources(): Promise<Readonly<TrustedReviewSources>> {
    const contents = await readFileOrUndefined(trustedReviewSourcesPath);
    if (contents == undefined) {
        trustedReviewSourcesCache.snapshot = undefined;
        return {
            repo: [],
            owner: [],
            author: [],
        };
    }
    if (trustedReviewSourcesCache.snapshot?.contents !== contents) {
        trustedReviewSourcesCache.snapshot = {
            contents,
            sources: parseJsonWithShape(contents, trustedReviewSourcesShape),
        };
    }
    return trustedReviewSourcesCache.snapshot.sources;
}

/**
 * The name a {@link ReviewTrustKey} entry is stored and compared under.
 *
 * @category Internal
 */
export function toReviewTrustName({
    kind,
    owner,
    repoName,
    author,
}: Readonly<{
    kind: ReviewTrustKey;
    owner: string;
    repoName: string;
    author: string;
}>) {
    return {
        repo: `${owner}/${repoName}`,
        owner,
        author,
    }[kind].toLowerCase();
}

/**
 * Whether a PR's source (its repo or its repo's owner) and its author are trusted in `sources`. An
 * unknown author is never trusted.
 *
 * @category Util
 */
export function checkReviewTrust({
    sources,
    owner,
    repoName,
    author,
}: Readonly<{
    sources: Readonly<TrustedReviewSources>;
    owner: string;
    repoName: string;
    author: string;
}>) {
    function isTrusted(kind: ReviewTrustKey) {
        return (
            !!sources[kind].length &&
            sources[kind].includes(
                toReviewTrustName({
                    kind,
                    owner,
                    repoName,
                    author,
                }),
            )
        );
    }
    return {
        isSourceTrusted: isTrusted('repo') || isTrusted('owner'),
        isAuthorTrusted: !!author && isTrusted('author'),
    };
}

/**
 * Same as {@link checkReviewTrust} but reads the saved trust. A review started from a trusted
 * folder, set as `originFolder`, also has a trusted source.
 *
 * @category Util
 */
export async function readReviewTrust({
    owner,
    repoName,
    author,
    originFolder,
    trustedFolders,
    readReviewSources = readTrustedReviewSources,
}: Readonly<{
    owner: string;
    repoName: string;
    author: string;
    originFolder?: string | undefined;
    /** Read from disk when missing. */
    trustedFolders?: ReadonlyArray<string> | undefined;
    readReviewSources?: typeof readTrustedReviewSources | undefined;
}>) {
    const trust = checkReviewTrust({
        sources: await readReviewSources(),
        owner,
        repoName,
        author,
    });
    return {
        ...trust,
        isSourceTrusted:
            trust.isSourceTrusted ||
            (!!originFolder &&
                !isReviewFolder(originFolder) &&
                !!findTrustingFolder({
                    folder: originFolder,
                    trustedFolders: trustedFolders || (await readFolderTrustLists()).folders,
                })),
    };
}

const reviewTrustWrites = new PromiseQueue();

/**
 * Trusts a repo, owner, or PR author.
 *
 * @category Util
 */
export async function saveReviewTrust({
    kind,
    name,
}: Readonly<{
    kind: ReviewTrustKey;
    /** `<owner>/<repo>` for a repo. */
    name: string;
}>) {
    const normalizedName = name.trim().toLowerCase();
    if (!normalizedName) {
        throw new Error(`Name the ${kind} to trust.`);
    }
    await reviewTrustWrites.add(async () => {
        const sources = await readTrustedReviewSources();
        const otherNames = sources[kind].filter((savedName) => savedName !== normalizedName);
        await writeFileAtomically({
            path: trustedReviewSourcesPath,
            contents: JSON.stringify(
                {
                    ...sources,
                    [kind]: [
                        ...otherNames,
                        normalizedName,
                    ],
                },
                undefined,
                4,
            ),
        });
    });
}
