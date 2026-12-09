import {SidebarSorting, type FolderInfo, type SavedRepo} from '@agent-storm/common';
import {getPrRingRank} from '@agent-storm/core/frontend';
import {assertWrap, check} from '@augment-vir/assert';
import {
    filterMap,
    getOrSetFromMap,
    pickObjectKeys,
    type PartialWithUndefined,
} from '@augment-vir/common';
import {convertDuration} from 'date-vir';
import {type Thread} from '../build-api.js';
import {type ThreadRepoGroup} from './thread-timeline.js';

type RepoGroupSortInputs = Readonly<{
    folderInfo: ReadonlyMap<string, Readonly<FolderInfo>>;
    /** Repo paths in the order manual sorting shows them. */
    folderOrder: ReadonlyArray<string>;
    /** Thread ids in the order manual sorting shows them. */
    threadOrder: ReadonlyArray<string>;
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
                thread: Readonly<Thread>,
                inputs: Pick<RepoGroupSortInputs, NoInfer<InputKey>>,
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
    Pick<RepoGroupSortParams, 'groups' | 'sorting' | 'sortFolders'> &
        Readonly<PartialWithUndefined<RepoGroupSortInputs>> &
        Readonly<{sortedGroups: ReturnType<typeof sortRepoGroups>}>
>();
const hasMultipleThreadsByGroupList = new WeakMap<RepoGroupSortParams['groups'], boolean>();
const hasMultipleCheckoutsByThreadList = new WeakMap<ReadonlyArray<Readonly<Thread>>, boolean>();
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
const branchSearchTextByFolder = new WeakMap<Readonly<FolderInfo>, string>();
const prSearchTextByFolder = new WeakMap<Readonly<FolderInfo>, string>();
const searchTextByThread = new WeakMap<
    Readonly<Thread>,
    Readonly<{
        title: string;
        worktreeBranch: string;
    }>
>();

const emptyOrder: ReadonlyArray<string> = [];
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
    return getOrSetFromMap(orderIndexesByList, order, () => {
        const indexes = new Map<string, number>();
        order.forEach((entry, index) => {
            indexes.set(entry, index);
        });
        return indexes;
    });
}

function defineRepoGroupSort<const InputKey extends keyof RepoGroupSortInputs>(
    definition: RepoGroupSort<InputKey>,
) {
    return definition;
}

function getThreadRingRank(
    thread: Readonly<Thread> | undefined,
    folderInfo: RepoGroupSortInputs['folderInfo'],
) {
    const folder = thread && folderInfo.get(thread.cwd);
    return folder ? getPrRingRank(folder) : -1;
}

/**
 * Larger keys come first. Group ties use the repo name, then latest activity. Thread ties keep
 * their order.
 */
const repoGroupSorts: Readonly<Record<SidebarSorting, RepoGroupSort>> = {
    [SidebarSorting.Name]: defineRepoGroupSort({
        inputKeys: [],
    }),
    [SidebarSorting.Date]: defineRepoGroupSort({
        inputKeys: [
            'folderInfo',
        ],
        groupSortKey(group, {folderInfo}) {
            return folderInfo.get(group.repo.path)?.createdAtMs || 0;
        },
    }),
    [SidebarSorting.Activity]: defineRepoGroupSort({
        inputKeys: [],
        groupSortKey(group) {
            return group.threads[0]?.lastUserMessageAt ?? 0;
        },
    }),
    [SidebarSorting.Status]: defineRepoGroupSort({
        inputKeys: [
            'folderInfo',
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

/**
 * Keeps whole folders whose name, branch, or PR number matches, and otherwise the threads whose
 * title, branch, or working folder's branch or PR number matches, so an issue id in a branch name
 * finds its thread.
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
    const folderMatchesByPath = new Map<string, boolean>();
    function folderMatchesNeedle(path: string) {
        return getOrSetFromMap(folderMatchesByPath, path, () => {
            const folder = folderInfo.get(path);
            if (!folder) {
                return false;
            }
            return (
                getOrSetFromMap(branchSearchTextByFolder, folder, () => {
                    return folder.branch?.toLowerCase() || '';
                }).includes(needle) ||
                getOrSetFromMap(prSearchTextByFolder, folder, () => {
                    const prNumber = folder.prUrl?.match(/\/pull\/(\d+)/)?.[1];
                    return prNumber ? `#${prNumber}` : '';
                }).includes(needle)
            );
        });
    }
    const matches = filterMap(
        candidates,
        (group) => {
            if (
                group.repo.name.toLowerCase().includes(needle) ||
                folderMatchesNeedle(group.repo.path)
            ) {
                return group;
            }
            const threads = group.threads.filter((thread) => {
                const searchText = getOrSetFromMap(searchTextByThread, thread, () => {
                    return {
                        title: thread.title.toLowerCase(),
                        worktreeBranch: thread.worktreeBranch?.toLowerCase() || '',
                    };
                });
                return (
                    searchText.title.includes(needle) ||
                    searchText.worktreeBranch.includes(needle) ||
                    (thread.cwd !== group.repo.path && folderMatchesNeedle(thread.cwd))
                );
            });
            if (!threads.length) {
                return undefined;
            }
            return threads.length === group.threads.length
                ? group
                : {
                      ...group,
                      threads,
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
    const filteredGroups = groups.filter((group) => {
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
    });
    const previousGroups = cachedVisibility?.groups;
    const shownGroups =
        previousGroups?.length === filteredGroups.length &&
        filteredGroups.every((group, index) => group === previousGroups[index])
            ? previousGroups
            : filteredGroups;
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
    onlyShowRecent,
    showHidden,
    searchQuery,
}: RepoGroupVisibilityParams &
    Pick<RepoGroupSortParams, 'folderInfo'> &
    Readonly<
        {
            sorting: SidebarSorting | undefined;
            searchQuery: string;
        } & PartialWithUndefined<
            Pick<RepoGroupSortParams, 'sortFolders' | 'folderOrder' | 'threadOrder'>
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
    const requestedSorting = sorting ?? SidebarSorting.Name;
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

function sortRepoGroups({groups, sorting, sortFolders, ...inputs}: RepoGroupSortParams) {
    const {threadSortKey} = repoGroupSorts[sorting];
    const groupSortKey = sortFolders ? repoGroupSorts[sorting].groupSortKey : undefined;
    if (!groupSortKey && !threadSortKey) {
        return groups.toSorted(compareRepoGroups);
    }
    const orderedGroups = groupSortKey
        ? groups
        : getOrSetFromMap(alphabeticalGroupsByList, groups, () => {
              return groups.toSorted(compareRepoGroups);
          });
    const rankedGroups = orderedGroups.map((group) => {
        const rankedThreads =
            threadSortKey &&
            group.threads.length > 1 &&
            /**
             * Status keys threads by their checkout, so a group whose threads share one checkout
             * ties on every key and sorting would change nothing.
             */
            (sorting !== SidebarSorting.Status ||
                getOrSetFromMap(hasMultipleCheckoutsByThreadList, group.threads, () => {
                    const firstCheckout = group.threads[0]?.cwd;
                    return group.threads.some(({cwd}) => cwd !== firstCheckout);
                }))
                ? group.threads.map((thread) => {
                      return {
                          thread,
                          sortKey: threadSortKey(thread, inputs),
                      };
                  })
                : undefined;
        /** Threads already in the order the sort below produces skip it and keep their group as is. */
        const threadsToSort = rankedThreads?.some(({sortKey}, index) => {
            return sortKey > (rankedThreads[index - 1]?.sortKey ?? Infinity);
        })
            ? rankedThreads
            : undefined;
        if (threadsToSort) {
            threadsToSort.sort((first, second) => second.sortKey - first.sortKey);
        }
        return {
            group: threadsToSort
                ? {
                      ...group,
                      threads: threadsToSort.map(({thread}) => thread),
                  }
                : group,
            sortKey: groupSortKey?.(group, inputs, rankedThreads?.[0]?.sortKey) ?? 0,
        };
    });
    if (groupSortKey) {
        rankedGroups.sort((first, second) => {
            return second.sortKey - first.sortKey || compareRepoGroups(first.group, second.group);
        });
    }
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
    return [
        ...order
            .filter((item, index) => existingIds.has(item) && orderIndexes.get(item) === index)
            .map((item) => {
                return reorderedIds.has(item) ? assertWrap.isDefined(refills.next().value) : item;
            }),
        ...refills,
    ];
}
