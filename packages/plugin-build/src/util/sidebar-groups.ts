import {type FolderInfo, type SavedRepo, SidebarSorting} from '@agent-storm/common';
import {getPrRingRank} from '@agent-storm/core/frontend';
import {calculateRelativeDate, createUtcFullDate, getNowInUtcTimezone, isDateAfter} from 'date-vir';
import {type Thread} from '../build-api.js';
import {type ThreadRepoGroup} from './thread-timeline.js';

const repoNameCollator = new Intl.Collator(undefined, {
    sensitivity: 'base',
});

/**
 * Each sorting's key for the threads within a folder, largest first. Ties keep their order, and
 * `undefined` keeps every thread's order.
 */
const threadSortKeys: Record<
    SidebarSorting,
    | ((
          params: Readonly<{
              thread: Readonly<Thread>;
              folderInfo: ReadonlyMap<string, Readonly<FolderInfo>>;
          }>,
      ) => number)
    | undefined
> = {
    [SidebarSorting.Name]: undefined,
    [SidebarSorting.Date]: undefined,
    [SidebarSorting.Activity]: undefined,
    /** The ring a thread row shows is its working folder's. */
    [SidebarSorting.Status]({thread, folderInfo}) {
        const folder = folderInfo.get(thread.cwd);
        return folder ? getPrRingRank(folder) : -1;
    },
};

/** Each sorting's key, largest first. Ties, and every group under name sorting, go by name. */
const groupSortKeys: Record<
    SidebarSorting,
    (
        params: Readonly<{
            group: ThreadRepoGroup;
            folder: Readonly<FolderInfo> | undefined;
        }>,
    ) => number
> = {
    [SidebarSorting.Name]() {
        return 0;
    },
    [SidebarSorting.Date]({folder}) {
        return folder?.createdAtMs || 0;
    },
    /**
     * Activity reorders the threads within each folder, not the folders themselves: folders with a
     * thread go first, and the rest go last.
     */
    [SidebarSorting.Activity]({group}) {
        return group.threads.length ? 1 : 0;
    },
    /** Same folder order as activity; the status rings reorder the threads within each folder. */
    [SidebarSorting.Status](params) {
        return groupSortKeys[SidebarSorting.Activity](params);
    },
};

function filterBySearch(groups: ReadonlyArray<ThreadRepoGroup>, query: string) {
    const needle = query.toLowerCase();
    return groups.flatMap((group) => {
        if (group.repo.name.toLowerCase().includes(needle)) {
            return [
                group,
            ];
        }
        const threads = group.threads.filter((thread) => {
            return thread.title.toLowerCase().includes(needle);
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
}: Readonly<{
    groups: ReadonlyArray<ThreadRepoGroup>;
    repos: ReadonlyArray<Readonly<SavedRepo>>;
    onlyShowRecent: boolean | undefined;
    showHidden: boolean;
}>) {
    const reposByPath = Map.groupBy(repos, ({path}) => path);
    const cutoff = calculateRelativeDate(getNowInUtcTimezone(), {
        days: -7,
    });
    return groups.filter((group) => {
        const repo = reposByPath.get(group.repo.path)?.[0];
        const lastInteractedAtMs = repo?.lastInteractedAtMs;
        if (repo?.hiddenAtMs) {
            return showHidden;
        } else if (!onlyShowRecent || group.threads.length) {
            return true;
        } else {
            return (
                lastInteractedAtMs != undefined &&
                isDateAfter({
                    fullDate: createUtcFullDate(lastInteractedAtMs),
                    relativeTo: cutoff,
                })
            );
        }
    });
}

/**
 * The sidebar's groups after the header's search or its "Hide Inactive" and "Show Hidden" filters,
 * in the selected order. A search spans inactive and hidden folders too, and keeps every thread of
 * a folder whose name matches.
 */
export function arrangeRepoGroups({
    groups,
    folderInfo,
    repos,
    sorting,
    onlyShowRecent,
    showHidden,
    searchQuery,
}: Readonly<{
    groups: ReadonlyArray<ThreadRepoGroup>;
    folderInfo: ReadonlyMap<string, Readonly<FolderInfo>>;
    repos: ReadonlyArray<Readonly<SavedRepo>>;
    sorting: SidebarSorting | undefined;
    onlyShowRecent: boolean | undefined;
    showHidden: boolean;
    searchQuery: string;
}>) {
    const trimmedQuery = searchQuery.trim();
    const shownGroups = trimmedQuery
        ? filterBySearch(groups, trimmedQuery)
        : filterByVisibility({
              groups,
              repos,
              onlyShowRecent,
              showHidden,
          });
    const selectedSorting = sorting ?? SidebarSorting.Name;
    const threadSortKey = threadSortKeys[selectedSorting];
    return shownGroups
        .map((group) => {
            return {
                group: threadSortKey
                    ? {
                          ...group,
                          threads: group.threads
                              .map((thread) => {
                                  return {
                                      thread,
                                      sortKey: threadSortKey({
                                          thread,
                                          folderInfo,
                                      }),
                                  };
                              })
                              .toSorted((first, second) => second.sortKey - first.sortKey)
                              .map(({thread}) => thread),
                      }
                    : group,
                sortKey: groupSortKeys[selectedSorting]({
                    group,
                    folder: folderInfo.get(group.repo.path),
                }),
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
