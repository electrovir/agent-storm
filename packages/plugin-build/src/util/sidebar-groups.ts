import {SidebarSorting, type FolderInfo, type SavedRepo} from '@agent-storm/common';
import {getPrRingRank} from '@agent-storm/core/frontend';
import {assertWrap} from '@augment-vir/assert';
import {getOrSetFromMap, pickObjectKeys, type PartialWithUndefined} from '@augment-vir/common';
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
    }>;

type RepoGroupSort<InputKey extends keyof RepoGroupSortInputs = keyof RepoGroupSortInputs> =
    Readonly<
        {inputKeys: ReadonlyArray<InputKey>} & PartialWithUndefined<{
            groupSortKey: (
                group: Readonly<ThreadRepoGroup>,
                inputs: Pick<RepoGroupSortInputs, NoInfer<InputKey>>,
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
    Pick<RepoGroupSortParams, 'groups' | 'sorting'> &
        Readonly<PartialWithUndefined<RepoGroupSortInputs>> &
        Readonly<{sortedGroups: ReturnType<typeof sortRepoGroups>}>
>();

const searchMatchesByList = new WeakMap<
    RepoGroupSortParams['groups'],
    Readonly<{
        needle: string;
        folderInfo: RepoGroupSortInputs['folderInfo'];
        groups: ReadonlyArray<ThreadRepoGroup>;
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

/** `item`'s index in `order`, or -1 when `order` doesn't list it. */
function findOrderIndex({order, item}: Readonly<{order: ReadonlyArray<string>; item: string}>) {
    const indexes = getOrSetFromMap(orderIndexesByList, order, () => {
        return new Map(
            order.map((entry, index) => {
                return [
                    entry,
                    index,
                ];
            }),
        );
    });
    return indexes.get(item) ?? -1;
}

function defineRepoGroupSort<const InputKey extends keyof RepoGroupSortInputs>(
    definition: RepoGroupSort<InputKey>,
) {
    return definition;
}

function groupHasThreadsSortKey(group: Readonly<ThreadRepoGroup>) {
    return group.threads.length ? 1 : 0;
}

/** Larger keys come first. Group ties use the repo name. Thread ties keep their order. */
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
        groupSortKey: groupHasThreadsSortKey,
    }),
    [SidebarSorting.Status]: defineRepoGroupSort({
        inputKeys: [
            'folderInfo',
        ],
        groupSortKey: groupHasThreadsSortKey,
        /** The ring a thread row shows is its working folder's. */
        threadSortKey(thread, {folderInfo}) {
            const folder = folderInfo.get(thread.cwd);
            return folder ? getPrRingRank(folder) : -1;
        },
    }),
    [SidebarSorting.Manual]: defineRepoGroupSort({
        inputKeys: [
            'folderOrder',
            'threadOrder',
        ],
        /** Folders added since the last drag go last. */
        groupSortKey(group, {folderOrder}) {
            const index = findOrderIndex({
                order: folderOrder,
                item: group.repo.path,
            });
            return index < 0 ? -folderOrder.length : -index;
        },
        /** A thread started since the last drag goes first, so it's where a new thread is expected. */
        threadSortKey(thread, {threadOrder}) {
            const index = findOrderIndex({
                order: threadOrder,
                item: thread.id,
            });
            return index < 0 ? 0 : -1 - index;
        },
    }),
};

/** A folder's searchable text besides its name: its branch, and its PR as `#123`. */
function getFolderSearchTexts(folder: Readonly<FolderInfo> | undefined) {
    const prNumber = folder?.prUrl?.match(/\/pull\/(\d+)/)?.[1];
    return [
        folder?.branch,
        prNumber ? `#${prNumber}` : undefined,
    ];
}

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
    function matchesNeedle(texts: ReadonlyArray<string | null | undefined>) {
        return texts.some((text) => !!text && text.toLowerCase().includes(needle));
    }
    const matches = candidates.flatMap((group) => {
        if (
            matchesNeedle([
                group.repo.name,
                ...getFolderSearchTexts(folderInfo.get(group.repo.path)),
            ])
        ) {
            return [
                group,
            ];
        }
        const threads = group.threads.filter((thread) => {
            return matchesNeedle([
                thread.title,
                thread.worktreeBranch,
                ...getFolderSearchTexts(folderInfo.get(thread.cwd)),
            ]);
        });
        return threads.length
            ? [
                  {
                      ...group,
                      threads,
                  },
              ]
            : [];
    });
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
    const reposByPath = getOrSetFromMap(reposByPathCache, repos, () => {
        return new Map(
            repos.toReversed().map((repo) => {
                return [
                    repo.path,
                    repo,
                ] as const;
            }),
        );
    });
    const evaluatedGroups = groups.map((group) => {
        const repo = reposByPath.get(group.repo.path);
        if (repo?.hiddenAtMs) {
            return {
                group,
                isShown: showHidden,
            };
        } else if (cutoffMs == undefined || group.threads.length) {
            return {
                group,
                isShown: true,
            };
        }
        const activityMs =
            repo?.lastInteractedAtMs == undefined ? undefined : Math.trunc(repo.lastInteractedAtMs);
        return {
            group,
            isShown: activityMs != undefined && activityMs > cutoffMs,
            expiryMs: activityMs,
        };
    });
    const shownGroups = evaluatedGroups.filter(({isShown}) => isShown).map(({group}) => group);
    visibleGroupsByList.set(groups, {
        groups: shownGroups,
        repos,
        showHidden,
        cutoffMs,
        nextExpiryCutoffMs: evaluatedGroups.reduce((earliest, {isShown, expiryMs}) => {
            return isShown && expiryMs != undefined ? Math.min(earliest, expiryMs) : earliest;
        }, Infinity),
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
        } & PartialWithUndefined<Pick<RepoGroupSortParams, 'folderOrder' | 'threadOrder'>>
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
    const sortParams = {
        groups: shownGroups,
        sorting: sorting ?? SidebarSorting.Name,
        folderInfo,
        folderOrder: folderOrder || emptyOrder,
        threadOrder: threadOrder || emptyOrder,
    };
    const {inputKeys} = repoGroupSorts[sortParams.sorting];
    const cachedSort = sortedGroupsByList.get(groups);
    if (
        cachedSort?.sorting === sortParams.sorting &&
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
        ...pickObjectKeys(sortParams, inputKeys),
        sortedGroups,
    });
    return sortedGroups;
}

function sortRepoGroups({groups, sorting, ...inputs}: RepoGroupSortParams) {
    const {groupSortKey, threadSortKey} = repoGroupSorts[sorting];
    if (!groupSortKey && !threadSortKey) {
        return groups.toSorted((first, second) => {
            return repoNameCollator.compare(first.repo.name, second.repo.name);
        });
    }
    return groups
        .map((group) => {
            return {
                group: threadSortKey
                    ? {
                          ...group,
                          threads: group.threads
                              .map((thread) => {
                                  return {
                                      thread,
                                      sortKey: threadSortKey(thread, inputs),
                                  };
                              })
                              .toSorted((first, second) => second.sortKey - first.sortKey)
                              .map(({thread}) => thread),
                      }
                    : group,
                sortKey: groupSortKey?.(group, inputs) ?? 0,
            };
        })
        .toSorted((first, second) => {
            return (
                second.sortKey - first.sortKey ||
                repoNameCollator.compare(first.group.repo.name, second.group.repo.name)
            );
        })
        .map(({group}) => group);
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
    return [
        ...order
            .filter((item) => existingIds.has(item))
            .map((item) => {
                return reorderedIds.has(item) ? assertWrap.isDefined(refills.next().value) : item;
            }),
        ...refills,
    ];
}
