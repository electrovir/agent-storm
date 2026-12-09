import {assertWrap, check} from '@augment-vir/assert';
import {arrayToObject, getOrSetFromMap} from '@augment-vir/common';
import {ThreadItemKind, type Thread, type ThreadItem} from '../build-api.js';

/** A checkout the sidebar lists threads under. */
export type ThreadRepo = Readonly<{
    path: string;
    name: string;
}>;

/** One repo's threads in the sidebar. */
export type ThreadRepoGroup = {
    repo: ThreadRepo;
    /** Latest user message first. */
    threads: Thread[];
    /** Latest activity across the folder's threads, including threads filtered out by search. */
    latestThreadUpdate: number;
};

/** Epoch milliseconds of the latest activity among `threads`, or 0 when there are none. */
export function findLatestUpdate(threads: ReadonlyArray<Readonly<Thread>>) {
    return threads.reduce((latest, thread) => Math.max(latest, thread.updatedAt), 0);
}

/** The last segment of `path`, for a repo the app's folder list doesn't name. */
export function findPathName(path: string) {
    return path.split('/').findLast(Boolean) || path;
}

const listedPathsByRepos = new WeakMap<
    ReadonlyArray<ThreadRepo>,
    ReadonlySet<ThreadRepo['path']>
>();

/**
 * Groups threads in saved repo order. Repos missing from `repos` get groups at the end, ordered by
 * path.
 */
export function groupThreadsByRepo({
    repos,
    threads,
}: Readonly<{
    repos: ReadonlyArray<ThreadRepo>;
    threads: ReadonlyArray<Readonly<Thread>>;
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
    const listedPaths = getOrSetFromMap(listedPathsByRepos, repos, () => {
        return new Set(repos.map(({path}) => path));
    });
    const threadsByRepo = Map.groupBy(threads, ({repoPath}) => repoPath);
    const unlistedRepoPaths: string[] = [];
    for (const repoPath of threadsByRepo.keys()) {
        if (!listedPaths.has(repoPath)) {
            unlistedRepoPaths.push(repoPath);
        }
    }
    unlistedRepoPaths.sort();
    const unlistedRepos = unlistedRepoPaths.map((repoPath) => {
        return {
            path: repoPath,
            name: findPathName(repoPath),
        };
    });

    return [
        ...repos,
        ...unlistedRepos,
    ].map((repo) => {
        const repoThreads =
            threadsByRepo
                .get(repo.path)
                ?.toSorted((first, second) => second.lastUserMessageAt - first.lastUserMessageAt) ||
            [];
        return {
            repo,
            threads: repoThreads,
            latestThreadUpdate: findLatestUpdate(repoThreads),
        };
    });
}

/** Replaces the thread with the same id, or adds it first. */
export function upsertThread(threads: ReadonlyArray<Readonly<Thread>>, thread: Readonly<Thread>) {
    return threads.some((existing) => existing.id === thread.id)
        ? threads.map((existing) => (existing.id === thread.id ? thread : existing))
        : [
              thread,
              ...threads,
          ];
}

/** Replaces items with the same id, adds the rest, and orders the result by timeline position. */
export function upsertItems({
    items,
    changedItems,
}: Readonly<{
    items: ReadonlyArray<Readonly<ThreadItem>>;
    changedItems: ReadonlyArray<Readonly<ThreadItem>>;
}>) {
    /**
     * Runs for every streamed item change, so ids are collected without `new
     * Set(changedItems.map(...))`'s intermediate array.
     */
    const changedItemIds = new Set<ThreadItem['id']>();
    changedItems.forEach(({id}) => {
        changedItemIds.add(id);
    });
    const mergedItems = items.filter((item) => !changedItemIds.has(item.id));
    changedItems.forEach((item) => {
        mergedItems.push(item);
    });
    /**
     * Streamed items normally arrive in order, so a backwards scan for an out-of-order pair skips
     * the sort in the common case.
     */
    let followingOrder = Infinity;
    for (let itemIndex = mergedItems.length - 1; itemIndex >= 0; itemIndex--) {
        const order = assertWrap.isDefined(mergedItems[itemIndex]).order;
        if (order <= followingOrder) {
            followingOrder = order;
        } else {
            return mergedItems.sort((first, second) => first.order - second.order);
        }
    }
    return mergedItems;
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
    const itemIndex = items.findLastIndex((item) => item.id === itemId);
    if (itemIndex < 0) {
        return {
            items,
            updatedItemKind: undefined,
        };
    }
    const item = assertWrap.isDefined(items[itemIndex]);
    const nextItems = items.with(itemIndex, {
        ...item,
        text: item.text + delta,
    });
    const timings = turnTimingsByItems.get(items);
    if (timings) {
        turnTimingsByItems.set(nextItems, timings);
    }
    const layout = timelineLayoutsByItems.get(items);
    if (layout && (layout.changedItemIndex == undefined || layout.changedItemIndex === itemIndex)) {
        timelineLayoutsByItems.set(nextItems, {
            ...layout,
            changedItemIndex: itemIndex,
        });
    }
    return {
        items: nextItems,
        updatedItemKind: item.kind,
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
const timelineLayoutsByItems = new WeakMap<
    ReadonlyArray<Readonly<ThreadItem>>,
    {
        timeline: TimelineEntry[];
        rowStarts: ReadonlyArray<number>;
        changedItemIndex: number | undefined;
    }
>();

/** Splits a thread's ordered items into timeline rows, folding each run of work items into one. */
export function buildTimeline(items: ReadonlyArray<Readonly<ThreadItem>>): TimelineEntry[] {
    const layout = timelineLayoutsByItems.get(items);
    if (layout) {
        const changedItemIndex = layout.changedItemIndex;
        if (changedItemIndex == undefined) {
            return layout.timeline;
        }
        const rowIndex = layout.rowStarts.findLastIndex((start) => start <= changedItemIndex);
        const rowStart = assertWrap.isDefined(layout.rowStarts[rowIndex]);
        const oldEntry = assertWrap.isDefined(layout.timeline[rowIndex]);
        const entry: TimelineEntry = {
            ...oldEntry,
            items: items.slice(rowStart, rowStart + oldEntry.items.length),
        };
        const timeline = layout.timeline.with(rowIndex, entry);
        entriesByFirstItem.set(assertWrap.isDefined(items[rowStart]), entry);
        timelineLayoutsByItems.set(items, {
            ...layout,
            timeline,
            changedItemIndex: undefined,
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
        if (kind === TimelineEntryKind.Work) {
            while (endIndex < items.length) {
                const nextItem = items[endIndex];
                if (!nextItem || timelineEntryKinds[nextItem.kind] !== TimelineEntryKind.Work) {
                    break;
                }
                endIndex++;
            }
        }
        while (endIndex < items.length && !(endIndex in items)) {
            isSparse = true;
            endIndex++;
        }
        rowStarts.push(itemIndex);
        const cachedEntry = entriesByFirstItem.get(item);
        if (
            cachedEntry?.kind === kind &&
            cachedEntry.key === item.id &&
            cachedEntry.items.length === endIndex - itemIndex &&
            (cachedEntry.items.length === 1 ||
                // eslint-disable-next-line unicorn/prefer-array-some -- some skips gaps in sparse timelines
                cachedEntry.items.findIndex(
                    (cachedItem, offset) => items[itemIndex + offset] !== cachedItem,
                ) < 0)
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
            changedItemIndex: undefined,
        });
    }
    return timeline;
}

/** When a finished turn started and ended, in epoch milliseconds. */
export type TurnTiming = {
    startedAt: number;
    endedAt: number;
};

const turnTimingsByItems = new WeakMap<
    ReadonlyArray<Readonly<ThreadItem>>,
    Map<boolean, Readonly<Record<ThreadItem['id'], Readonly<TurnTiming>>>>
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
    const timings = getOrSetFromMap(turnTimingsByItems, items, () => new Map());
    return getOrSetFromMap(timings, isLatestTurnOpen, () => {
        const openTurnId = isLatestTurnOpen
            ? items.findLast((item) => item.turnId)?.turnId
            : undefined;
        const turns = new Map<
            ThreadItem['turnId'],
            {
                lastItem: Readonly<ThreadItem>;
                startedAt: number;
                latestUpdate: number;
            }
        >();
        items.forEach((item) => {
            if (!item.turnId || item.turnId === openTurnId) {
                return;
            }
            const turn = getOrSetFromMap(turns, item.turnId, () => {
                return {
                    lastItem: item,
                    startedAt: Number.POSITIVE_INFINITY,
                    latestUpdate: Number.NEGATIVE_INFINITY,
                };
            });
            turn.lastItem = item;
            turn.startedAt = Math.min(turn.startedAt, item.createdAt);
            turn.latestUpdate = Math.max(turn.latestUpdate, item.updatedAt);
        });
        return arrayToObject(Array.from(turns.values()), ({lastItem, startedAt, latestUpdate}) => {
            return {
                key: lastItem.id,
                value: {
                    startedAt,
                    endedAt: Math.max(startedAt, latestUpdate),
                } satisfies TurnTiming,
            };
        });
    });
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
    /** Counting per kind avoids `groupArrayBy` allocating an items array for every kind. */
    const counts = new Map<ThreadItemKind, number>();
    items.forEach(({kind}) => {
        counts.set(kind, (counts.get(kind) ?? 0) + 1);
    });
    const summaries = Array.from(
        counts,
        ([
            kind,
            count,
        ]) => workSummaries[kind]?.(count),
    ).filter(check.isDefined);
    const shown = summaries.slice(0, 2).join(', ');
    return summaries.length > 2 ? `${shown} +${summaries.length - 2} more` : shown;
}
