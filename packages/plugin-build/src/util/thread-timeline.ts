import {type FolderInfo} from '@agent-storm/common';
import {assertWrap, check} from '@augment-vir/assert';
import {setOwnValue, type PartialWithUndefined, type SelectFrom} from '@augment-vir/common';
import {
    ThreadItemKind,
    ThreadItemStatus,
    type SidebarThread,
    type ThreadItem,
} from '../build-api.js';
import {buildMinimapTurns, updateLastMinimapReply, type MinimapTurn} from './chat-minimap.js';
import {stripMessageAttachments} from './message-attachments.js';

/** A checkout the sidebar lists threads under. */
export type ThreadRepo = Readonly<{
    path: string;
    name: string;
}>;

/** One repo's threads in the sidebar. */
export type ThreadRepoGroup = {
    repo: ThreadRepo;
    /** Latest activity first. */
    threads: SidebarThread[];
    /** Latest activity across the folder's threads, including threads filtered out by search. */
    latestThreadUpdate: number;
};

/** Epoch milliseconds of the latest activity among `threads`, or 0 when there are none. */
export function findLatestUpdate(
    threads: ReadonlyArray<Readonly<SelectFrom<SidebarThread, {updatedAt: true}>>>,
) {
    return threads.reduce((latest, thread) => Math.max(latest, thread.updatedAt), 0);
}

/**
 * The branch a thread's sidebar label shows for its worktree. A worktree made outside Agent Storm,
 * such as by a worktree skill, has no `worktreeBranch`, so its folder's current branch stands in.
 */
export function findWorktreeBranch({
    thread,
    folderInfo,
}: Readonly<{
    thread: Readonly<SelectFrom<SidebarThread, {worktreeBranch: true}>>;
    folderInfo: Readonly<SelectFrom<FolderInfo, {branch: true; parentRepoPath: true}>> | undefined;
}>) {
    return thread.worktreeBranch || (folderInfo?.parentRepoPath ? folderInfo.branch : undefined);
}

/** The last segment of `path`, for a repo the app's folder list doesn't name. */
export function findPathName(path: string) {
    let end = path.length;
    while (end > 0 && path.charAt(end - 1) === '/') {
        end--;
    }
    return end ? path.slice(path.lastIndexOf('/', end - 1) + 1, end) : path;
}

const listedPathsByRepos = new WeakMap<
    ReadonlyArray<ThreadRepo>,
    ReadonlySet<ThreadRepo['path']>
>();

function readListedRepoPaths(repos: ReadonlyArray<ThreadRepo>) {
    const cached = listedPathsByRepos.get(repos);
    if (cached) {
        return cached;
    }
    const paths = new Set<ThreadRepo['path']>();
    repos.forEach(({path}) => {
        paths.add(path);
    });
    listedPathsByRepos.set(repos, paths);
    return paths;
}

/**
 * Groups threads in saved repo order. Repos missing from `repos` get groups at the end, ordered by
 * path.
 */
export function groupThreadsByRepo({
    repos,
    threads,
}: Readonly<{
    repos: ReadonlyArray<ThreadRepo>;
    threads: ReadonlyArray<Readonly<SidebarThread>>;
}>): ThreadRepoGroup[] {
    if (!threads.length) {
        return repos.map((repo) => {
            return {
                repo,
                threads: [],
                latestThreadUpdate: 0,
            };
        });
    }
    const listedPaths = readListedRepoPaths(repos);
    const hasUniqueRepoPaths = listedPaths.size === repos.length;
    const threadsByRepo = Map.groupBy(threads, ({repoPath}) => repoPath);
    const unlistedRepoPaths: string[] = [];
    for (const repoPath of threadsByRepo.keys()) {
        if (!listedPaths.has(repoPath)) {
            unlistedRepoPaths.push(repoPath);
        }
    }
    unlistedRepoPaths.sort();
    function buildGroup(repo: ThreadRepo) {
        const groupedThreads = threadsByRepo.get(repo.path);
        /** Two repos with the same path would otherwise get the same array as their `threads`. */
        const repoThreads = (hasUniqueRepoPaths ? groupedThreads : groupedThreads?.slice()) || [];
        if (repoThreads.length > 1) {
            repoThreads.sort((first, second) => second.updatedAt - first.updatedAt);
        }
        return {
            repo,
            threads: repoThreads,
            latestThreadUpdate: findLatestUpdate(repoThreads),
        };
    }
    const groups = Array.from(repos, buildGroup);
    unlistedRepoPaths.forEach((path) => {
        groups.push(
            buildGroup({
                path,
                name: findPathName(path),
            }),
        );
    });
    return groups;
}

/** Replaces the thread with the same id, or adds it first. */
export function upsertThread<Entry extends Readonly<{id: string}>>(
    threads: ReadonlyArray<Entry>,
    thread: Entry,
) {
    const id = thread.id;
    const index = threads.findIndex((existing: Entry | undefined) => existing?.id === id);
    if (index === -1) {
        return [
            thread,
            ...threads,
        ];
    }
    const updated = threads.slice();
    updated[index] = thread;
    for (let laterIndex = index + 1; laterIndex < updated.length; laterIndex++) {
        if (updated[laterIndex]?.id === id) {
            updated[laterIndex] = thread;
        }
    }
    return updated;
}

const timelineSummariesByItems = new WeakMap<
    ReadonlyArray<Readonly<ThreadItem>>,
    Readonly<
        PartialWithUndefined<{
            composerSummary: Readonly<{history: ReadonlyArray<string>; hasReply: boolean}>;
            minimapTurns: ReadonlyArray<Readonly<MinimapTurn>>;
        }>
    >
>();
const composerHistoryTextByItem = new WeakMap<Readonly<ThreadItem>, string>();

function readComposerHistoryText(item: Readonly<ThreadItem>) {
    const cached = composerHistoryTextByItem.get(item);
    if (cached != undefined) {
        return cached;
    }
    const text = stripMessageAttachments(item.text);
    composerHistoryTextByItem.set(item, text);
    return text;
}

const composerHistoryReaders: Readonly<
    PartialWithUndefined<Record<ThreadItemKind, (item: Readonly<ThreadItem>) => string>>
> = {
    [ThreadItemKind.UserMessage]: readComposerHistoryText,
    [ThreadItemKind.ShellCommand]({title}) {
        return `!${title}`;
    },
};

/** User messages and replies feed both summaries. Shell commands also feed composer history. */
function affectsTimelineSummaries(kind: ThreadItemKind) {
    return kind === ThreadItemKind.AssistantMessage || !!composerHistoryReaders[kind];
}

/** The composer history and reply availability for the loaded timeline. */
export function readComposerSummary(items: ReadonlyArray<Readonly<ThreadItem>>) {
    const cached = timelineSummariesByItems.get(items);
    if (cached?.composerSummary) {
        return cached.composerSummary;
    }
    const history: string[] = [];
    let hasReply = false;
    items.forEach((item) => {
        const kind = item.kind;
        hasReply ||= kind === ThreadItemKind.AssistantMessage;
        const text = composerHistoryReaders[kind]?.(item);
        if (text) {
            history.push(text);
        }
    });
    const summary = {
        history,
        hasReply,
    };
    timelineSummariesByItems.set(items, {
        ...cached,
        composerSummary: summary,
    });
    return summary;
}

/** Minimap turn previews for the loaded timeline. */
export function readMinimapTurns(items: ReadonlyArray<Readonly<ThreadItem>>) {
    const cached = timelineSummariesByItems.get(items);
    if (cached?.minimapTurns) {
        return cached.minimapTurns;
    }
    const minimapTurns = buildMinimapTurns(items);
    timelineSummariesByItems.set(items, {
        ...cached,
        minimapTurns,
    });
    return minimapTurns;
}

/** Item lists known to be sorted by `order`. A true value also means the last item's ID occurs once. */
const orderedItemLists = new WeakMap<ReadonlyArray<Readonly<ThreadItem>>, boolean>();

/** Replaces items with the same id, adds the rest, and orders the result by timeline position. */
export function upsertItems({
    items,
    changedItems,
}: Readonly<{
    items: ReadonlyArray<Readonly<ThreadItem>>;
    changedItems: ReadonlyArray<Readonly<ThreadItem>>;
}>) {
    /** Runs for every streamed item change, so a single changed item skips building a `Set`. */
    const changedItem = check.isLengthExactly(changedItems, 1) ? changedItems[0] : undefined;
    const changedId = changedItem?.id;
    const changedIds =
        changedId == undefined
            ? changedItems.reduce((ids, {id}) => ids.add(id), new Set<ThreadItem['id']>())
            : undefined;
    const lastItemIsUnique = orderedItemLists.get(items);
    const lastItem = lastItemIsUnique ? items.at(-1) : undefined;
    const replacesLastItem =
        changedItem != undefined && lastItem != undefined && lastItem.id === changedId;
    let summaries = timelineSummariesByItems.get(items);
    if (
        summaries &&
        (changedItems.some(({kind}) => affectsTimelineSummaries(kind)) ||
            (replacesLastItem && affectsTimelineSummaries(lastItem.kind)))
    ) {
        summaries = undefined;
    }
    const mergedItems = replacesLastItem
        ? items.with(-1, changedItem)
        : items.filter((item) => {
              const isReplaced = changedIds ? changedIds.has(item.id) : item.id === changedId;
              if (isReplaced && summaries && affectsTimelineSummaries(item.kind)) {
                  summaries = undefined;
              }
              return !isReplaced;
          });
    if (!replacesLastItem) {
        changedItems.forEach((item) => {
            mergedItems.push(item);
        });
    }
    const hasKnownOrder = lastItemIsUnique != undefined;
    const firstOrderCheckIndex = hasKnownOrder
        ? Math.max(0, mergedItems.length - changedItems.length - 1)
        : 0;
    /**
     * Streamed items normally arrive in order, so a backwards scan for an out-of-order pair skips
     * the sort in the common case.
     */
    let followingOrder = Infinity;
    for (let itemIndex = mergedItems.length - 1; itemIndex >= firstOrderCheckIndex; itemIndex--) {
        const order = assertWrap.isDefined(mergedItems[itemIndex]).order;
        if (order <= followingOrder) {
            followingOrder = order;
        } else {
            mergedItems.sort((first, second) => first.order - second.order);
            /** A NaN can compare as a tie with different orders, so the sort may leave inversions. */
            if (
                (hasKnownOrder ? changedItems : mergedItems).some(({order}) => Number.isNaN(order))
            ) {
                return mergedItems;
            }
            if (!hasKnownOrder) {
                summaries = undefined;
            }
            break;
        }
    }
    const changedLastItem =
        changedItem && mergedItems.at(-1) === changedItem ? changedItem : undefined;
    orderedItemLists.set(mergedItems, !!changedLastItem);
    if (summaries) {
        timelineSummariesByItems.set(mergedItems, summaries);
    }
    if (
        hasKnownOrder &&
        changedLastItem &&
        (mergedItems.length === items.length + 1 ||
            (mergedItems.length === items.length && items.at(-1)?.id === changedLastItem.id))
    ) {
        reuseTimelineForLastItem({
            items,
            nextItems: mergedItems,
            lastItem: changedLastItem,
        });
    }
    return mergedItems;
}

const deltaItemIndexes = new WeakMap<ReadonlyArray<Readonly<ThreadItem>>, number>();

function findDeltaItemIndex(items: ReadonlyArray<Readonly<ThreadItem>>, itemId: string) {
    const lastIndex = items.length - 1;
    if (items[lastIndex]?.id === itemId) {
        return lastIndex;
    }
    const previousIndex = deltaItemIndexes.get(items);
    if (previousIndex != undefined && items[previousIndex]?.id === itemId) {
        return previousIndex;
    }
    return items.findLastIndex((item) => item.id === itemId);
}

/** Appends a streamed `delta` to the matching item's text. An unknown item id changes nothing. */
export function applyItemDelta(
    items: ReadonlyArray<Readonly<ThreadItem>>,
    {
        itemId,
        delta,
    }: Readonly<{
        itemId: string;
        delta: string;
    }>,
) {
    const itemIndex = findDeltaItemIndex(items, itemId);
    if (itemIndex < 0) {
        return {
            items,
            updatedItemKind: undefined,
        };
    }
    const item = assertWrap.isDefined(items[itemIndex]);
    const nextItem = {
        ...item,
        text: item.text + delta,
    };
    const nextItems = items.with(itemIndex, nextItem);
    const updatedItemKind = item.kind;
    const summaries = timelineSummariesByItems.get(items);
    if (summaries?.minimapTurns && updatedItemKind === ThreadItemKind.AssistantMessage) {
        const minimapTurns =
            itemIndex === items.length - 1
                ? updateLastMinimapReply({
                      turns: summaries.minimapTurns,
                      previousItem: item,
                      nextItem,
                  })
                : undefined;
        if (summaries.composerSummary || minimapTurns) {
            timelineSummariesByItems.set(
                nextItems,
                minimapTurns === summaries.minimapTurns
                    ? summaries
                    : {
                          ...summaries,
                          minimapTurns,
                      },
            );
        }
    } else if (summaries && updatedItemKind !== ThreadItemKind.UserMessage) {
        timelineSummariesByItems.set(nextItems, summaries);
    }
    const lastItemIsUnique = orderedItemLists.get(items);
    if (lastItemIsUnique != undefined) {
        orderedItemLists.set(nextItems, lastItemIsUnique);
    }
    const earlierDeltaIndex =
        itemIndex < items.length - 1 ? itemIndex : deltaItemIndexes.get(items);
    if (earlierDeltaIndex != undefined) {
        deltaItemIndexes.set(nextItems, earlierDeltaIndex);
    }
    const timings = turnTimingsByItems.get(items);
    if (timings) {
        turnTimingsByItems.set(nextItems, timings);
    }
    const layout = timelineLayoutsByItems.get(items);
    if (layout?.changedRow) {
        const rowStart = assertWrap.isDefined(layout.rowStarts[layout.changedRow.index]);
        const rowEnd = layout.rowStarts[layout.changedRow.index + 1] ?? items.length;
        if (itemIndex >= rowStart && itemIndex < rowEnd) {
            timelineLayoutsByItems.set(nextItems, layout);
        }
    } else if (layout) {
        timelineLayoutsByItems.set(nextItems, {
            ...layout,
            changedRow: {
                index: findTimelineRowIndex(layout.rowStarts, itemIndex),
                isTextOnly: true,
            },
        });
    }
    return {
        items: nextItems,
        updatedItemKind,
    };
}

/** How the chat timeline shows a run of thread items. */
export enum TimelineEntryKind {
    UserMessage = 'userMessage',
    AssistantMessage = 'assistantMessage',
    /** Consecutive work items, folded into one collapsible work log. */
    Work = 'work',
    Notice = 'notice',
    QuestionAnswer = 'questionAnswer',
    ShellCommand = 'shellCommand',
}

const timelineEntryKinds: Record<ThreadItemKind, TimelineEntryKind> = {
    [ThreadItemKind.UserMessage]: TimelineEntryKind.UserMessage,
    [ThreadItemKind.AssistantMessage]: TimelineEntryKind.AssistantMessage,
    [ThreadItemKind.Reasoning]: TimelineEntryKind.Work,
    [ThreadItemKind.Command]: TimelineEntryKind.Work,
    [ThreadItemKind.FileChange]: TimelineEntryKind.Work,
    [ThreadItemKind.ToolCall]: TimelineEntryKind.Work,
    [ThreadItemKind.Plan]: TimelineEntryKind.Work,
    [ThreadItemKind.Notice]: TimelineEntryKind.Notice,
    [ThreadItemKind.QuestionAnswer]: TimelineEntryKind.QuestionAnswer,
    [ThreadItemKind.ShellCommand]: TimelineEntryKind.ShellCommand,
};

/** One row of the chat timeline. Only a work entry holds more than one item. */
export type TimelineEntry = Readonly<{
    kind: TimelineEntryKind;
    /** The first item's id, which stays the same as the entry grows. */
    key: string;
    items: ReadonlyArray<Readonly<ThreadItem>>;
}>;

/**
 * Skips rebuilding a timeline entry, and keeps its `items` array identity, while the run starting
 * at the same first item is unchanged.
 */
const entriesByFirstItem = new WeakMap<Readonly<ThreadItem>, TimelineEntry>();
/** The caches below are only valid for the exact `items` array they were computed from. */
const imagePathsByEntryItems = new WeakMap<TimelineEntry['items'], ThreadItem['imagePaths']>();
const workSummariesByItems = new WeakMap<TimelineEntry['items'], string>();
const liveItemIndexesByEntryItems = new WeakMap<TimelineEntry['items'], number>();
const timelineLayoutsByItems = new WeakMap<
    ReadonlyArray<Readonly<ThreadItem>>,
    {
        timeline: TimelineEntry[];
        rowStarts: ReadonlyArray<number>;
        changedRow: Readonly<{index: number; isTextOnly: boolean}> | undefined;
    }
>();

function reuseTimelineForLastItem({
    items,
    nextItems,
    lastItem,
}: Readonly<{
    items: TimelineEntry['items'];
    nextItems: TimelineEntry['items'];
    lastItem: Readonly<ThreadItem>;
}>) {
    const layout = timelineLayoutsByItems.get(items);
    const kind = layout?.timeline.at(-1)?.kind;
    const isAppend = nextItems.length > items.length;
    if (
        !layout ||
        kind !== timelineEntryKinds[lastItem.kind] ||
        (isAppend && kind !== TimelineEntryKind.Work)
    ) {
        return;
    }
    const index = layout.timeline.length - 1;
    if (layout.changedRow && layout.changedRow.index !== index) {
        return;
    }
    timelineLayoutsByItems.set(
        nextItems,
        layout.changedRow?.isTextOnly === false
            ? layout
            : {
                  ...layout,
                  changedRow: {
                      index,
                      isTextOnly: false,
                  },
              },
    );
    /** The timeline element caches label placement by timing record and row index. */
    const priorTurns =
        lastItem.turnId === items.at(-1)?.turnId
            ? turnTimingsByItems.get(items)?.priorTurns
            : undefined;
    if (priorTurns) {
        turnTimingsByItems.set(nextItems, {
            priorTurns,
        });
    }
}

/** The image paths of every item in a timeline entry, as one array that is reused per `items` array. */
export function readTimelineImagePaths(items: TimelineEntry['items']) {
    const cached = imagePathsByEntryItems.get(items);
    if (cached) {
        return cached;
    }
    const paths = items.flatMap(({imagePaths}) => imagePaths);
    imagePathsByEntryItems.set(items, paths);
    return paths;
}

/** The last in-progress item of a timeline entry, or `undefined` when none is in progress. */
export function findLastLiveTimelineItem(items: TimelineEntry['items']) {
    const cachedIndex = liveItemIndexesByEntryItems.get(items);
    const itemIndex =
        cachedIndex ?? items.findLastIndex(({status}) => status === ThreadItemStatus.InProgress);
    if (cachedIndex == undefined) {
        liveItemIndexesByEntryItems.set(items, itemIndex);
    }
    return itemIndex < 0 ? undefined : items[itemIndex];
}

function findTimelineRowIndex(rowStarts: ReadonlyArray<number>, itemIndex: number) {
    let last = rowStarts.length - 1;
    if (assertWrap.isDefined(rowStarts[last]) <= itemIndex) {
        return last;
    }
    last--;
    let first = 0;
    while (first < last) {
        const middle = Math.ceil((first + last) / 2);
        if (assertWrap.isDefined(rowStarts[middle]) <= itemIndex) {
            first = middle;
        } else {
            last = middle - 1;
        }
    }
    return first;
}

/** Splits a thread's ordered items into timeline rows, folding each run of work items into one. */
export function buildTimeline(items: ReadonlyArray<Readonly<ThreadItem>>): TimelineEntry[] {
    const layout = timelineLayoutsByItems.get(items);
    if (layout) {
        if (!layout.changedRow) {
            return layout.timeline;
        }
        const rowIndex = layout.changedRow.index;
        const rowStart = assertWrap.isDefined(layout.rowStarts[rowIndex]);
        const rowEnd = layout.rowStarts[rowIndex + 1] ?? items.length;
        const oldEntry = assertWrap.isDefined(layout.timeline[rowIndex]);
        const entry: TimelineEntry = {
            ...oldEntry,
            items: items.slice(rowStart, rowEnd),
        };
        if (layout.changedRow.isTextOnly) {
            if (oldEntry.kind === TimelineEntryKind.Work) {
                const imagePaths = imagePathsByEntryItems.get(oldEntry.items);
                if (imagePaths) {
                    imagePathsByEntryItems.set(entry.items, imagePaths);
                }
                const summary = workSummariesByItems.get(oldEntry.items);
                if (summary != undefined) {
                    workSummariesByItems.set(entry.items, summary);
                }
            }
            const liveItemIndex = liveItemIndexesByEntryItems.get(oldEntry.items);
            if (liveItemIndex != undefined) {
                liveItemIndexesByEntryItems.set(entry.items, liveItemIndex);
            }
        }
        const timeline = layout.timeline.with(rowIndex, entry);
        entriesByFirstItem.set(assertWrap.isDefined(items[rowStart]), entry);
        timelineLayoutsByItems.set(items, {
            ...layout,
            timeline,
            changedRow: undefined,
        });
        return timeline;
    }

    const timeline: TimelineEntry[] = [];
    const rowStarts: number[] = [];
    let isSparse = false;
    let endIndex = 0;
    while (endIndex < items.length) {
        const itemIndex = endIndex;
        const item = items[itemIndex];
        endIndex++;
        if (!item) {
            isSparse = true;
            continue;
        }
        const kind = timelineEntryKinds[item.kind];
        const cachedEntry = entriesByFirstItem.get(item);
        let hasSameItems = !!cachedEntry;
        if (kind === TimelineEntryKind.Work) {
            while (endIndex < items.length) {
                const nextItem = items[endIndex];
                if (!nextItem || timelineEntryKinds[nextItem.kind] !== TimelineEntryKind.Work) {
                    break;
                }
                hasSameItems &&= cachedEntry?.items[endIndex - itemIndex] === nextItem;
                endIndex++;
            }
        }
        while (endIndex < items.length && !(endIndex in items)) {
            isSparse = true;
            hasSameItems &&= cachedEntry?.items[endIndex - itemIndex] == undefined;
            endIndex++;
        }
        rowStarts.push(itemIndex);
        if (
            cachedEntry?.kind === kind &&
            cachedEntry.key === item.id &&
            cachedEntry.items.length === endIndex - itemIndex &&
            (cachedEntry.items.length === 1 || hasSameItems)
        ) {
            timeline.push(cachedEntry);
            continue;
        }
        const entry = {
            kind,
            key: item.id,
            items: items.slice(itemIndex, endIndex),
        };
        entriesByFirstItem.set(item, entry);
        timeline.push(entry);
    }
    /** `Array.with` fills holes, which can change where an entry ends. */
    if (!isSparse) {
        timelineLayoutsByItems.set(items, {
            timeline,
            rowStarts,
            changedRow: undefined,
        });
    }
    return timeline;
}

/** When a finished turn started and ended, in epoch milliseconds. */
export type TurnTiming = {
    startedAt: number;
    endedAt: number;
};

type TurnTimingsByItem = Readonly<Record<ThreadItem['id'], Readonly<TurnTiming>>>;

export const emptyTurnTimings: TurnTimingsByItem = Object.freeze({});

const turnTimingsByItems = new WeakMap<
    ReadonlyArray<Readonly<ThreadItem>>,
    PartialWithUndefined<{
        allTurns: TurnTimingsByItem;
        priorTurns: TurnTimingsByItem;
    }>
>();

/**
 * Times each finished turn from its items, keyed by the id of the turn's last item, which the
 * timing shows under. Leaves out the latest turn while `isLatestTurnOpen`. A turn ends at its
 * latest item change, so a note the app adds after the turn, such as a move to a worktree, extends
 * it.
 */
export function findTurnTimings({
    items,
    isLatestTurnOpen,
}: Readonly<{
    items: ReadonlyArray<Readonly<ThreadItem>>;
    isLatestTurnOpen: boolean;
}>) {
    const cachedTimings = turnTimingsByItems.get(items);
    const timingKey = isLatestTurnOpen ? 'priorTurns' : 'allTurns';
    const cached = cachedTimings?.[timingKey];
    if (cached) {
        return cached;
    }
    const openTurnId = isLatestTurnOpen ? items.findLast((item) => item.turnId)?.turnId : undefined;
    const turns = new Map<
        ThreadItem['turnId'],
        {
            lastItem: Readonly<ThreadItem>;
            startedAt: number;
            latestUpdate: number;
        }
    >();
    items.forEach((item) => {
        const {turnId} = item;
        if (!turnId || turnId === openTurnId) {
            return;
        }
        const turn = turns.get(turnId);
        if (!turn) {
            turns.set(turnId, {
                lastItem: item,
                startedAt: item.createdAt,
                latestUpdate: item.updatedAt,
            });
            return;
        }
        turn.lastItem = item;
        turn.startedAt = Math.min(turn.startedAt, item.createdAt);
        turn.latestUpdate = Math.max(turn.latestUpdate, item.updatedAt);
    });
    const timings: Record<ThreadItem['id'], TurnTiming> = turns.size ? {} : emptyTurnTimings;
    turns.forEach(({lastItem, startedAt, latestUpdate}) => {
        setOwnValue(timings, lastItem.id, {
            startedAt,
            endedAt: Math.max(startedAt, latestUpdate),
        });
    });
    if (cachedTimings) {
        cachedTimings[timingKey] = timings;
    } else {
        turnTimingsByItems.set(items, {
            [timingKey]: timings,
        });
    }
    return timings;
}

/** Counts a noun whose plural adds an "s". */
function pluralize(count: number, noun: string) {
    return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

const workSummaries: Record<ThreadItemKind, ((count: number) => string) | undefined> = {
    [ThreadItemKind.UserMessage]: undefined,
    [ThreadItemKind.AssistantMessage]: undefined,
    [ThreadItemKind.Notice]: undefined,
    [ThreadItemKind.QuestionAnswer]: undefined,
    [ThreadItemKind.ShellCommand]: undefined,
    [ThreadItemKind.Reasoning](count) {
        return count === 1 ? 'Thought' : `Thought ×${count}`;
    },
    [ThreadItemKind.Command](count) {
        return `Ran ${pluralize(count, 'command')}`;
    },
    [ThreadItemKind.FileChange](count) {
        return `Changed ${pluralize(count, 'file')}`;
    },
    [ThreadItemKind.ToolCall](count) {
        return `Used ${pluralize(count, 'tool')}`;
    },
    [ThreadItemKind.Plan]() {
        return 'Updated the plan';
    },
};

/**
 * One line naming what a work log did, in the order each kind of work first happened: at most two
 * kinds, then how many more kinds there were.
 *
 * @example
 *
 * ```ts
 * summarizeWork(items); // 'Ran 3 commands, Changed 1 file +1 more'
 * ```
 */
export function summarizeWork(items: ReadonlyArray<Readonly<ThreadItem>>) {
    if (items.length < 2) {
        const item = items[0];
        return item ? workSummaries[item.kind]?.(1) || '' : '';
    }
    const cachedSummary = workSummariesByItems.get(items);
    if (cachedSummary != undefined) {
        return cachedSummary;
    }
    /** Counting per kind avoids `groupArrayBy` allocating an items array for every kind. */
    const counts = new Map<ThreadItemKind, number>();
    items.forEach(({kind}) => {
        counts.set(kind, (counts.get(kind) ?? 0) + 1);
    });
    let shown = '';
    let kindCount = 0;
    counts.forEach((count, kind) => {
        const summarize = workSummaries[kind];
        if (!summarize) {
            return;
        }
        kindCount++;
        if (kindCount === 1) {
            shown = summarize(count);
        } else if (kindCount === 2) {
            shown += `, ${summarize(count)}`;
        }
    });
    const summary = kindCount > 2 ? `${shown} +${kindCount - 2} more` : shown;
    workSummariesByItems.set(items, summary);
    return summary;
}
