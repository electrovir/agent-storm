import {SidebarSorting, type FolderInfo, type SavedRepo} from '@agent-storm/common';
import {getPrRingRank} from '@agent-storm/core/frontend';
import {assertWrap, check} from '@augment-vir/assert';
import {
    filterMap,
    getOrSetFromMap,
    pickObjectKeys,
    type PartialWithUndefined,
    type SelectFrom,
} from '@augment-vir/common';
import {convertDuration} from 'date-vir';
import {type SidebarThread} from '../build-api.js';
import {findPathName, type ThreadRepoGroup} from './thread-timeline.js';

type RepoGroupSortInputs = Readonly<{
    folderInfo: ReadonlyMap<string, Readonly<FolderInfo>>;
    /** Repo paths in the order manual sorting shows them. */
    folderOrder: ReadonlyArray<string>;
    /** Thread ids in the order manual sorting shows them. */
    threadOrder: ReadonlyArray<string>;
    /** Epoch milliseconds of the latest user message in each thread's chats, by sidebar thread id. */
    chatMessageAt: ReadonlyMap<SidebarThread['id'], number>;
}>;

type RepoGroupSortParams = RepoGroupSortInputs &
    Readonly<{
        groups: ReadonlyArray<ThreadRepoGroup>;
        sorting: SidebarSorting;
        /** Without it, folders are listed by name and only their threads follow `sorting`. */
        sortFolders: boolean;
    }>;

type RepoGroupSort<InputKey extends keyof RepoGroupSortInputs = keyof RepoGroupSortInputs> =
    Readonly<
        {inputKeys: ReadonlyArray<InputKey>} & PartialWithUndefined<{
            groupSortKey: (
                group: Readonly<ThreadRepoGroup>,
                inputs: Pick<RepoGroupSortInputs, NoInfer<InputKey>>,
                highestThreadSortKey: number | undefined,
            ) => number;
            threadSortKey: (
                thread: Readonly<SidebarThread>,
                inputs: Pick<RepoGroupSortInputs, NoInfer<InputKey>>,
                activity: number,
            ) => number;
        }>
    >;

type RepoGroupVisibilityParams = Readonly<{
    groups: RepoGroupSortParams['groups'];
    repos: ReadonlyArray<Readonly<SavedRepo>>;
    onlyShowRecent: boolean | undefined;
    showHidden: boolean;
}>;

const visibleGroupsByList = new WeakMap<
    RepoGroupVisibilityParams['groups'],
    Omit<RepoGroupVisibilityParams, 'onlyShowRecent'> &
        Readonly<{
            cutoffMs: number | undefined;
            nextExpiryCutoffMs: number;
        }>
>();

const sortedGroupsByList = new WeakMap<
    RepoGroupSortParams['groups'],
    SelectFrom<RepoGroupSortParams, {groups: true; sorting: true; sortFolders: true}> &
        Readonly<PartialWithUndefined<RepoGroupSortInputs>> &
        Readonly<{sortedGroups: ReturnType<typeof sortRepoGroups>}>
>();
const hasMultipleThreadsByGroupList = new WeakMap<RepoGroupSortParams['groups'], boolean>();
const alphabeticalGroupsByList = new WeakMap<
    RepoGroupSortParams['groups'],
    ReadonlyArray<ThreadRepoGroup>
>();

const searchMatchesByList = new WeakMap<
    RepoGroupSortParams['groups'],
    Readonly<{
        needle: string;
        folderInfo: RepoGroupSortInputs['folderInfo'];
        groups: ReadonlyArray<ThreadRepoGroup>;
    }>
>();
const searchNameByRepo = new WeakMap<ThreadRepoGroup['repo'], string>();
const searchTextByFolder = new WeakMap<
    Readonly<FolderInfo>,
    Readonly<{
        name: string;
        branch: string;
        pullRequestText?: string | undefined;
    }>
>();
const searchTextByThread = new WeakMap<
    Readonly<SidebarThread>,
    Readonly<{
        title: string;
        worktreeBranch: string;
        cwdName: string;
    }>
>();

const emptyOrder: ReadonlyArray<string> = [];
const emptyChatMessageAt: RepoGroupSortInputs['chatMessageAt'] = new Map();
const orderIndexesByList = new WeakMap<ReadonlyArray<string>, ReadonlyMap<string, number>>();

const repoNameCollator = new Intl.Collator(undefined, {
    sensitivity: 'base',
});
const reposByPathCache = new WeakMap<
    ReadonlyArray<Readonly<SavedRepo>>,
    ReadonlyMap<SavedRepo['path'], Readonly<SavedRepo>>
>();

export function getSavedReposByPath(repos: RepoGroupVisibilityParams['repos']) {
    return getOrSetFromMap(reposByPathCache, repos, () => {
        const firstRepoByPath = new Map<SavedRepo['path'], Readonly<SavedRepo>>();
        repos.forEach((repo) => {
            if (!firstRepoByPath.has(repo.path)) {
                firstRepoByPath.set(repo.path, repo);
            }
        });
        return firstRepoByPath;
    });
}

function getOrderIndexes(order: ReadonlyArray<string>) {
    const cached = orderIndexesByList.get(order);
    if (cached) {
        return cached;
    }
    const indexes = new Map<string, number>();
    order.forEach((entry, index) => {
        indexes.set(entry, index);
    });
    orderIndexesByList.set(order, indexes);
    return indexes;
}

function defineRepoGroupSort<const InputKey extends keyof RepoGroupSortInputs>(
    definition: RepoGroupSort<InputKey>,
) {
    return definition;
}

/** A message in any of a thread's chats counts as activity in that thread. */
function getThreadActivity(
    thread: Readonly<SidebarThread>,
    chatMessageAt: RepoGroupSortInputs['chatMessageAt'],
) {
    return Math.max(thread.createdAt, chatMessageAt.get(thread.id) ?? 0);
}

function getThreadRingRank(
    thread: Readonly<SidebarThread> | undefined,
    folderInfo: RepoGroupSortInputs['folderInfo'],
) {
    const folder = thread && folderInfo.get(thread.cwd);
    return folder ? getPrRingRank(folder) : -1;
}

/**
 * Larger keys come first. Group ties use the repo name, then latest activity. Thread ties use
 * latest activity.
 */
const repoGroupSorts: Readonly<Record<SidebarSorting, RepoGroupSort>> = {
    [SidebarSorting.Name]: defineRepoGroupSort({
        inputKeys: [
            'chatMessageAt',
        ],
        threadSortKey(_thread, _inputs, activity) {
            return activity;
        },
    }),
    [SidebarSorting.Date]: defineRepoGroupSort({
        inputKeys: [
            'folderInfo',
            'chatMessageAt',
        ],
        groupSortKey(group, {folderInfo}) {
            return folderInfo.get(group.repo.path)?.createdAtMs || 0;
        },
        threadSortKey(_thread, _inputs, activity) {
            return activity;
        },
    }),
    [SidebarSorting.Activity]: defineRepoGroupSort({
        inputKeys: [
            'chatMessageAt',
        ],
        groupSortKey(group, {chatMessageAt}, highestThreadSortKey) {
            return (
                highestThreadSortKey ??
                (group.threads[0] ? getThreadActivity(group.threads[0], chatMessageAt) : 0)
            );
        },
        threadSortKey(_thread, _inputs, activity) {
            return activity;
        },
    }),
    [SidebarSorting.Status]: defineRepoGroupSort({
        inputKeys: [
            'folderInfo',
            'chatMessageAt',
        ],
        /** A folder ranks as its highest-ranked thread. */
        groupSortKey(group, {folderInfo}, highestThreadSortKey) {
            return highestThreadSortKey ?? getThreadRingRank(group.threads[0], folderInfo);
        },
        /** The ring a thread row shows is its working folder's. */
        threadSortKey(thread, {folderInfo}) {
            return getThreadRingRank(thread, folderInfo);
        },
    }),
    [SidebarSorting.Manual]: defineRepoGroupSort({
        inputKeys: [
            'folderOrder',
            'threadOrder',
            'chatMessageAt',
        ],
        /** Folders added since the last drag go last. */
        groupSortKey(group, {folderOrder}) {
            const index = getOrderIndexes(folderOrder).get(group.repo.path);
            return index == undefined ? -folderOrder.length : -index;
        },
        /** A thread started since the last drag goes first, so it's where a new thread is expected. */
        threadSortKey(thread, {threadOrder}) {
            const index = getOrderIndexes(threadOrder).get(thread.id);
            return index == undefined ? 0 : -1 - index;
        },
    }),
};

/** Hand-written get and set because this runs for every group on each search keystroke. */
function readRepoSearchName(repo: ThreadRepoGroup['repo']) {
    const cached = searchNameByRepo.get(repo);
    if (cached != undefined) {
        return cached;
    }
    const normalized = repo.name.toLowerCase();
    searchNameByRepo.set(repo, normalized);
    return normalized;
}

function matchesFolderSearch(folder: Readonly<FolderInfo>, needle: string) {
    const cached = searchTextByFolder.get(folder);
    const name = cached ? cached.name : (folder.name || findPathName(folder.path)).toLowerCase();
    const branch = cached ? cached.branch : folder.branch?.toLowerCase() || '';
    if (name.includes(needle) || branch.includes(needle)) {
        if (!cached) {
            searchTextByFolder.set(folder, {
                name,
                branch,
            });
        }
        return true;
    } else if (cached?.pullRequestText != undefined) {
        return cached.pullRequestText.includes(needle);
    }
    const prNumber = folder.prUrl?.match(/\/pull\/(\d+)/)?.[1];
    const pullRequestText = prNumber ? `#${prNumber}` : '';
    searchTextByFolder.set(folder, {
        name,
        branch,
        pullRequestText,
    });
    return pullRequestText.includes(needle);
}

function readThreadSearchText(thread: Readonly<SidebarThread>) {
    const cached = searchTextByThread.get(thread);
    if (cached) {
        return cached;
    }
    const normalized = {
        title: thread.title.toLowerCase(),
        worktreeBranch: thread.worktreeBranch?.toLowerCase() || '',
        cwdName: thread.cwd === thread.repoPath ? '' : findPathName(thread.cwd).toLowerCase(),
    };
    searchTextByThread.set(thread, normalized);
    return normalized;
}

/**
 * Keeps whole folders whose name, branch, or PR number matches, and otherwise the threads whose
 * title, branch, or working folder's name, branch, or PR number matches, so an issue id in a branch
 * name or a worktree folder name finds its thread.
 */
function filterBySearch(
    groups: ReadonlyArray<ThreadRepoGroup>,
    folderInfo: RepoGroupSortInputs['folderInfo'],
    query: string,
) {
    const needle = query.toLowerCase();
    const cachedSearch = searchMatchesByList.get(groups);
    const reusableSearch = cachedSearch?.folderInfo === folderInfo ? cachedSearch : undefined;
    if (reusableSearch?.needle === needle) {
        return reusableSearch.groups;
    }
    const candidates =
        reusableSearch && needle.includes(reusableSearch.needle) ? reusableSearch.groups : groups;
    /**
     * Hand-written get and set because this runs for every group and thread on each search
     * keystroke.
     */
    const folderMatchesByPath = new Map<string, boolean>();
    function folderMatchesNeedle(path: string) {
        const cachedMatch = folderMatchesByPath.get(path);
        if (cachedMatch != undefined) {
            return cachedMatch;
        }
        const folder = folderInfo.get(path);
        const matches = !!folder && matchesFolderSearch(folder, needle);
        folderMatchesByPath.set(path, matches);
        return matches;
    }
    const matches = filterMap(
        candidates,
        (group) => {
            if (
                readRepoSearchName(group.repo).includes(needle) ||
                folderMatchesNeedle(group.repo.path)
            ) {
                return group;
            }
            /**
             * Runs for every group on each search keystroke, so a group with no match allocates no
             * array.
             */
            let matchedPrefixLength = 0;
            let threads: SidebarThread[] | undefined;
            group.threads.forEach((thread, index) => {
                const searchText = readThreadSearchText(thread);
                if (
                    searchText.title.includes(needle) ||
                    searchText.worktreeBranch.includes(needle) ||
                    (thread.cwd !== group.repo.path &&
                        (folderMatchesNeedle(thread.cwd) || searchText.cwdName.includes(needle)))
                ) {
                    if (index === matchedPrefixLength) {
                        matchedPrefixLength++;
                    } else {
                        threads ||= group.threads.slice(0, matchedPrefixLength);
                        threads.push(thread);
                    }
                }
            });
            if (!threads && !matchedPrefixLength) {
                return undefined;
            }
            return matchedPrefixLength === group.threads.length
                ? group
                : {
                      ...group,
                      threads: threads || group.threads.slice(0, matchedPrefixLength),
                  };
        },
        check.isDefined,
    );
    searchMatchesByList.set(groups, {
        needle,
        folderInfo,
        groups: matches,
    });
    return matches;
}

/**
 * A folder the user hid shows only while hidden folders are shown, whatever its activity. Any other
 * folder shows unless the "Hide Inactive" rule drops it: it has no threads and its saved repo
 * wasn't used recently.
 */
function filterByVisibility({
    groups,
    repos,
    onlyShowRecent,
    showHidden,
}: RepoGroupVisibilityParams) {
    if (showHidden && !onlyShowRecent) {
        return groups;
    }
    const cutoffMs = onlyShowRecent
        ? Date.now() -
          convertDuration(
              {
                  days: 7,
              },
              {
                  milliseconds: true,
              },
          ).milliseconds
        : undefined;
    const cachedVisibility = visibleGroupsByList.get(groups);
    if (
        cachedVisibility?.repos === repos &&
        cachedVisibility.showHidden === showHidden &&
        (cachedVisibility.cutoffMs == undefined
            ? cutoffMs == undefined
            : cutoffMs != undefined &&
              cutoffMs >= cachedVisibility.cutoffMs &&
              cutoffMs < cachedVisibility.nextExpiryCutoffMs)
    ) {
        return cachedVisibility.groups;
    }
    const reposByPath = getSavedReposByPath(repos);
    let nextExpiryCutoffMs = Infinity;
    function isVisible(group: Readonly<ThreadRepoGroup>) {
        const repo = reposByPath.get(group.repo.path);
        if (repo?.hiddenAtMs) {
            return showHidden;
        } else if (cutoffMs == undefined || group.threads.length) {
            return true;
        }
        const activityMs =
            repo?.lastInteractedAtMs == undefined ? undefined : Math.trunc(repo.lastInteractedAtMs);
        const isShown = activityMs != undefined && activityMs > cutoffMs;
        if (isShown) {
            nextExpiryCutoffMs = Math.min(nextExpiryCutoffMs, activityMs);
        }
        return isShown;
    }
    const previousGroups = cachedVisibility?.groups || groups;
    let filteredGroups: ThreadRepoGroup[] | undefined;
    let shownCount = 0;
    groups.forEach((group) => {
        if (!isVisible(group)) {
            return;
        }
        if (!filteredGroups && group !== previousGroups[shownCount]) {
            filteredGroups = previousGroups.slice(0, shownCount);
        }
        filteredGroups?.push(group);
        shownCount++;
    });
    /** Returns the cached array itself when the shown groups are an unchanged prefix of it. */
    const shownGroups =
        filteredGroups ||
        (previousGroups.length === shownCount
            ? previousGroups
            : previousGroups.slice(0, shownCount));
    visibleGroupsByList.set(groups, {
        groups: shownGroups,
        repos,
        showHidden,
        cutoffMs,
        nextExpiryCutoffMs,
    });
    return shownGroups;
}

/**
 * The sidebar's groups after the header's search or its "Hide Inactive" and "Show Hidden" filters,
 * in the selected order. A search spans inactive and hidden folders too, and keeps every thread of
 * a folder whose name, branch, or PR number matches.
 */
export function arrangeRepoGroups({
    groups,
    folderInfo,
    repos,
    sorting,
    sortFolders,
    folderOrder,
    threadOrder,
    chatMessageAt,
    onlyShowRecent,
    showHidden,
    searchQuery,
}: RepoGroupVisibilityParams &
    SelectFrom<RepoGroupSortParams, {folderInfo: true}> &
    Readonly<
        {
            sorting: SidebarSorting | undefined;
            searchQuery: string;
        } & PartialWithUndefined<
            SelectFrom<
                RepoGroupSortParams,
                {sortFolders: true; folderOrder: true; threadOrder: true; chatMessageAt: true}
            >
        >
    >) {
    const trimmedQuery = searchQuery.trim();
    const shownGroups = trimmedQuery
        ? filterBySearch(groups, folderInfo, trimmedQuery)
        : filterByVisibility({
              groups,
              repos,
              onlyShowRecent,
              showHidden,
          });
    const requestedSorting = sorting || SidebarSorting.Name;
    /**
     * When the requested sorting cannot change the order (no folder sorting and no group with
     * several threads to rank), sort as Name so these inputs share its cache entry.
     */
    const useRequestedSorting =
        sortFolders ||
        (!!repoGroupSorts[requestedSorting].threadSortKey &&
            getOrSetFromMap(hasMultipleThreadsByGroupList, shownGroups, () => {
                return shownGroups.some(({threads}) => threads.length > 1);
            }));
    const sortParams = {
        groups: shownGroups,
        sorting: useRequestedSorting ? requestedSorting : SidebarSorting.Name,
        sortFolders: !!sortFolders,
        folderInfo,
        folderOrder: folderOrder || emptyOrder,
        threadOrder: threadOrder || emptyOrder,
        chatMessageAt: chatMessageAt || emptyChatMessageAt,
    };
    const {inputKeys} = repoGroupSorts[sortParams.sorting];
    const cachedSort = sortedGroupsByList.get(groups);
    if (
        cachedSort?.sorting === sortParams.sorting &&
        cachedSort.sortFolders === sortParams.sortFolders &&
        inputKeys.every((key) => cachedSort[key] === sortParams[key]) &&
        (cachedSort.groups === shownGroups ||
            (cachedSort.groups.length === shownGroups.length &&
                shownGroups.every((group, index) => group === cachedSort.groups[index])))
    ) {
        return cachedSort.sortedGroups;
    }
    const sortedGroups = sortRepoGroups(sortParams);
    sortedGroupsByList.set(groups, {
        groups: shownGroups,
        sorting: sortParams.sorting,
        sortFolders: sortParams.sortFolders,
        ...pickObjectKeys(sortParams, inputKeys),
        sortedGroups,
    });
    return sortedGroups;
}

/** Typed through `toSorted` because a plain signature with two same-typed parameters fails lint. */
const compareRepoGroups: NonNullable<
    Parameters<ReadonlyArray<Readonly<ThreadRepoGroup>>['toSorted']>[0]
> = function compareRepoGroups(first, second) {
    return (
        repoNameCollator.compare(first.repo.name, second.repo.name) ||
        second.latestThreadUpdate - first.latestThreadUpdate
    );
};

const compareRankedThreads: NonNullable<
    Parameters<ReadonlyArray<Readonly<{sortKey: number; activity: number}>>['toSorted']>[0]
> = function compareRankedThreads(first, second) {
    return second.sortKey - first.sortKey || second.activity - first.activity;
};

function sortRepoGroups({groups, sorting, sortFolders, ...inputs}: RepoGroupSortParams) {
    const {threadSortKey} = repoGroupSorts[sorting];
    const groupSortKey = sortFolders ? repoGroupSorts[sorting].groupSortKey : undefined;
    if (!groupSortKey && !threadSortKey) {
        return groups.toSorted(compareRepoGroups);
    }
    function rankGroupThreads(group: Readonly<ThreadRepoGroup>) {
        return threadSortKey && group.threads.length > 1
            ? group.threads.map((thread) => {
                  const activity = getThreadActivity(thread, inputs.chatMessageAt);
                  return {
                      thread,
                      sortKey: threadSortKey(thread, inputs, activity),
                      activity,
                  };
              })
            : undefined;
    }

    function sortGroupThreads(
        group: Readonly<ThreadRepoGroup>,
        rankedThreads: ReturnType<typeof rankGroupThreads>,
    ) {
        /** Threads already in the order the sort below produces skip it and keep their group as is. */
        if (
            rankedThreads?.some((ranked, index) => {
                const previous = rankedThreads[index - 1];
                return previous && compareRankedThreads(previous, ranked) > 0;
            })
        ) {
            rankedThreads.sort(compareRankedThreads);
            return {
                ...group,
                threads: rankedThreads.map(({thread}) => thread),
            };
        }
        return group;
    }

    if (!groupSortKey) {
        const alphabeticalGroups = getOrSetFromMap(alphabeticalGroupsByList, groups, () => {
            return groups.toSorted(compareRepoGroups);
        });
        return alphabeticalGroups.map((group) => sortGroupThreads(group, rankGroupThreads(group)));
    }
    const rankedGroups = groups.map((group) => {
        const rankedThreads = rankGroupThreads(group);
        return {
            group: sortGroupThreads(group, rankedThreads),
            sortKey: groupSortKey(group, inputs, rankedThreads?.[0]?.sortKey),
        };
    });
    rankedGroups.sort((first, second) => {
        return second.sortKey - first.sortKey || compareRepoGroups(first.group, second.group);
    });
    return rankedGroups.map(({group}) => group);
}

/**
 * `order` after a drag moved `moved` to `insertIndex` among the rest of `shown`, the items the
 * sidebar listed in their current order. Shown items `order` didn't list join it, listed items that
 * weren't shown keep their places, and items missing from `existing` drop out.
 */
export function moveInManualOrder({
    order,
    existing,
    shown,
    moved,
    insertIndex,
}: Readonly<{
    order: ReadonlyArray<string>;
    existing: ReadonlyArray<string>;
    shown: ReadonlyArray<string>;
    moved: string;
    insertIndex: number;
}>) {
    const reordered = shown.filter((item) => item !== moved).toSpliced(insertIndex, 0, moved);
    if (!order.length) {
        return reordered;
    }
    const existingIds = new Set(existing);
    const reorderedIds = new Set(reordered);
    const refills = reordered.values();
    const orderIndexes = getOrderIndexes(order);
    const updatedOrder: string[] = [];
    order.forEach((item, index) => {
        if (existingIds.has(item) && orderIndexes.get(item) === index) {
            updatedOrder.push(
                reorderedIds.has(item) ? assertWrap.isDefined(refills.next().value) : item,
            );
        }
    });
    for (const refill of refills) {
        updatedOrder.push(refill);
    }
    return updatedOrder;
}
