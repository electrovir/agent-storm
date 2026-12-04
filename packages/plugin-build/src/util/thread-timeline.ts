import {assertWrap, check} from '@augment-vir/assert';
import {
    arrayToObject,
    filterMap,
    getObjectTypedEntries,
    getObjectTypedValues,
    groupArrayBy,
} from '@augment-vir/common';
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
};

/** Epoch milliseconds of the latest activity among `threads`, or 0 when there are none. */
export function findLatestUpdate(threads: ReadonlyArray<Readonly<Thread>>) {
    return threads.reduce((latest, thread) => Math.max(latest, thread.updatedAt), 0);
}

/** The last segment of `path`, for a repo the app's folder list doesn't name. */
export function findPathName(path: string) {
    return path.split('/').findLast(Boolean) || path;
}

/**
 * Groups threads under the repos they belong to. A thread whose repo isn't in `repos` still gets a
 * group, named after its path. Repos with the latest thread activity go first; repos without
 * threads keep their order from `repos`, after them.
 */
export function groupThreadsByRepo({
    repos,
    threads,
}: Readonly<{
    repos: ReadonlyArray<ThreadRepo>;
    threads: ReadonlyArray<Readonly<Thread>>;
}>): ThreadRepoGroup[] {
    const listedPaths = new Set(repos.map((repo) => repo.path));
    const threadsByRepo = Map.groupBy(threads, ({repoPath}) => repoPath);
    const unlistedRepos = [
        ...threadsByRepo.keys(),
    ]
        .filter((repoPath) => !listedPaths.has(repoPath))
        .toSorted()
        .map((repoPath) => {
            return {
                path: repoPath,
                name: findPathName(repoPath),
            };
        });

    return [
        ...repos,
        ...unlistedRepos,
    ]
        .map((repo) => {
            const repoThreads = (threadsByRepo.get(repo.path) || []).toSorted(
                (first, second) => second.lastUserMessageAt - first.lastUserMessageAt,
            );
            return {
                group: {
                    repo,
                    threads: repoThreads,
                },
                latestUpdate: findLatestUpdate(repoThreads),
            };
        })
        .toSorted((first, second) => second.latestUpdate - first.latestUpdate)
        .map(({group}) => group);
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
    const changedItemIds = new Set(changedItems.map((item) => item.id));
    return [
        ...items.filter((item) => !changedItemIds.has(item.id)),
        ...changedItems,
    ].toSorted((first, second) => first.order - second.order);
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
        return items;
    }
    const item = assertWrap.isDefined(items[itemIndex]);
    return items.with(itemIndex, {
        ...item,
        text: item.text + delta,
    });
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

/** Splits a thread's ordered items into timeline rows, folding each run of work items into one. */
export function buildTimeline(items: ReadonlyArray<Readonly<ThreadItem>>): TimelineEntry[] {
    const entryStarts = filterMap(
        items,
        (item, itemIndex) => {
            const kind = timelineEntryKinds[item.kind];
            const previousItem = items[itemIndex - 1];
            if (
                kind === TimelineEntryKind.Work &&
                previousItem &&
                timelineEntryKinds[previousItem.kind] === TimelineEntryKind.Work
            ) {
                return undefined;
            }
            return {
                item,
                itemIndex,
                kind,
            };
        },
        check.isDefined,
    );
    return entryStarts.map(({item, itemIndex, kind}, entryIndex) => {
        const endIndex = entryStarts[entryIndex + 1]?.itemIndex ?? items.length;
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
            return cachedEntry;
        }
        const entry = {
            kind,
            key: item.id,
            items: items.slice(itemIndex, endIndex),
        };
        entriesByFirstItem.set(item, entry);
        return entry;
    });
}

/** When a finished turn started and ended, in epoch milliseconds. */
export type TurnTiming = {
    startedAt: number;
    endedAt: number;
};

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
    const openTurnId = isLatestTurnOpen ? items.findLast((item) => item.turnId)?.turnId : undefined;
    const turns = getObjectTypedValues(
        groupArrayBy(
            items.filter((item) => item.turnId && item.turnId !== openTurnId),
            (item) => item.turnId,
            {
                useRequired: true,
            },
        ),
    );
    return arrayToObject(turns, (turnItems) => {
        const startedAt = turnItems.reduce(
            (earliest, {createdAt}) => Math.min(earliest, createdAt),
            Number.POSITIVE_INFINITY,
        );
        return {
            key: assertWrap.isDefined(turnItems.at(-1)).id,
            value: {
                startedAt,
                endedAt: turnItems.reduce(
                    (latest, {updatedAt}) => Math.max(latest, updatedAt),
                    startedAt,
                ),
            } satisfies TurnTiming,
        };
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
    const summaries = getObjectTypedEntries(
        groupArrayBy(items, ({kind}) => kind, {
            useRequired: true,
        }),
    ).flatMap(
        ([
            kind,
            group,
        ]) => {
            const summarize = workSummaries[kind];
            return summarize ? [summarize(group.length)] : [];
        },
    );
    const shown = summaries.slice(0, 2).join(', ');
    return summaries.length > 2 ? `${shown} +${summaries.length - 2} more` : shown;
}
