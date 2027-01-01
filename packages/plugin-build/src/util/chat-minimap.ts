import {getOrSetFromMap, type SelectFrom} from '@augment-vir/common';
import {ThreadItemKind, type ThreadItem} from '../build-api.js';
import {stripMessageAttachments} from './message-attachments.js';

/** The hover preview shows a few lines, so longer text is cut before it is parsed. */
const maxPreviewSourceLength = 1500;

/** One user message on a chat's minimap. */
export type MinimapTurn = {
    /** The user message's item id. */
    id: string;
    /** Markdown, without the message's attachment paths. Empty for an attachments-only message. */
    userText: string;
    /** Markdown of the last assistant message the user message got. Empty before there is one. */
    replyText: string;
};

type MinimapTurnList = ReadonlyArray<Readonly<MinimapTurn>>;

/** Lists derived by editing a reply share an identity for their ordered IDs. */
const turnOrderKeys = new WeakMap<MinimapTurnList, object>();

/** Skips re-trimming and clipping the same assistant message on every turn rebuild. */
const replyTextByItem = new WeakMap<Readonly<ThreadItem>, string>();
/** Reuses a turn object while its user message, id, and reply text are unchanged. */
const turnsByUserItem = new WeakMap<Readonly<ThreadItem>, Readonly<MinimapTurn>>();

function clipMinimapPreview(text: string) {
    return text.trim().slice(0, maxPreviewSourceLength);
}

/** Updates the last turn's preview after text is appended to its latest assistant item. */
export function updateLastMinimapReply({
    turns,
    previousItem,
    nextItem,
}: Readonly<{
    turns: MinimapTurnList;
    previousItem: Readonly<ThreadItem>;
    nextItem: Readonly<ThreadItem>;
}>) {
    const lastTurn = turns.at(-1);
    if (!lastTurn) {
        return turns;
    }
    const previousPreview = replyTextByItem.get(previousItem);
    const replyText =
        previousPreview?.length === maxPreviewSourceLength
            ? previousPreview
            : clipMinimapPreview(nextItem.text);
    replyTextByItem.set(nextItem, replyText);
    /** A blank reply leaves the last non-empty reply in the preview. */
    if (!replyText || lastTurn.replyText === replyText) {
        return turns;
    }
    const nextTurns = turns.with(-1, {
        ...lastTurn,
        replyText,
    });
    turnOrderKeys.set(
        nextTurns,
        getOrSetFromMap(turnOrderKeys, turns, () => {
            return {};
        }),
    );
    return nextTurns;
}

export function haveSameMinimapTurnIds({
    previous,
    next,
}: Readonly<{
    previous: MinimapTurnList;
    next: MinimapTurnList;
}>) {
    const orderKey = turnOrderKeys.get(previous);
    if (orderKey && orderKey === turnOrderKeys.get(next)) {
        return true;
    } else {
        return (
            previous.length === next.length &&
            next.every((nextTurn, index) => {
                return previous[index] === nextTurn || previous[index]?.id === nextTurn.id;
            })
        );
    }
}

/** A minimap entry for each user message in `items`, in timeline order. */
export function buildMinimapTurns(items: ReadonlyArray<Readonly<ThreadItem>>) {
    const firstUserIndex = items.findIndex((item: Readonly<ThreadItem> | undefined) => {
        return item?.kind === ThreadItemKind.UserMessage;
    });
    if (firstUserIndex < 0) {
        return [];
    }

    const turns: MinimapTurn[] = [];
    let replyText = '';
    for (let index = items.length - 1; index >= firstUserIndex; index--) {
        const item = items[index];
        if (item?.kind !== ThreadItemKind.UserMessage) {
            if (!replyText && item?.kind === ThreadItemKind.AssistantMessage) {
                const cachedText = replyTextByItem.get(item);
                if (cachedText == undefined) {
                    replyText = clipMinimapPreview(item.text);
                    replyTextByItem.set(item, replyText);
                } else {
                    replyText = cachedText;
                }
            }
            continue;
        }
        const id = item.id || '';
        const previousTurn = turnsByUserItem.get(item);
        if (previousTurn?.id === id && previousTurn.replyText === replyText) {
            turns.push(previousTurn);
        } else {
            const turn = {
                id,
                userText: previousTurn
                    ? previousTurn.userText
                    : clipMinimapPreview(stripMessageAttachments(item.text)),
                replyText,
            };
            turnsByUserItem.set(item, turn);
            turns.push(turn);
        }
        replyText = '';
    }
    return turns.reverse();
}

function findTurnBoundary(turnCount: number, isBeforeBoundary: (index: number) => boolean) {
    let start = 0;
    let end = turnCount;
    while (start < end) {
        const middle = Math.floor((start + end) / 2);
        if (isBeforeBoundary(middle)) {
            start = middle + 1;
        } else {
            end = middle;
        }
    }
    return start;
}

const emptyVisibleTurnIds: ReadonlyArray<string> = Object.freeze([]);

/** Entries are in vertical layout order. The last turn ends at `contentBottom`. */
export function getMinimapViewport({
    entries,
    view,
    contentBottom,
    jumpOffset,
    previousInViewIds = emptyVisibleTurnIds,
}: Readonly<{
    entries: ArrayLike<
        Readonly<{
            getAttribute: Element['getAttribute'];
            getBoundingClientRect(): SelectFrom<DOMRectReadOnly, {top: true}>;
        }>
    >;
    view: Readonly<SelectFrom<DOMRectReadOnly, {top: true; bottom: true}>>;
    contentBottom: number;
    jumpOffset: number;
    /**
     * The `inViewIds` of the last call. When the visible turn ids match it, the returned
     * `inViewIds` is this same array, so a caller can compare by identity.
     */
    previousInViewIds?: ReadonlyArray<string> | undefined;
}>) {
    const topsByIndex = new Map<number, number>();
    function readTurnTop(index: number) {
        const cached = topsByIndex.get(index);
        if (cached != undefined) {
            return cached;
        }
        const top = entries[index]?.getBoundingClientRect().top ?? contentBottom;
        topsByIndex.set(index, top);
        return top;
    }

    const firstVisible = findTurnBoundary(entries.length, (index) => {
        return readTurnTop(index + 1) <= view.top;
    });
    const afterVisible = findTurnBoundary(entries.length, (index) => {
        return readTurnTop(index) < view.bottom;
    });
    const visibleCount = Math.max(0, afterVisible - firstVisible);
    const jumpTarget = view.top + jumpOffset;
    let currentId: string | undefined;
    let changedIds: string[] | undefined =
        previousInViewIds.length === visibleCount ? undefined : [];
    for (let offset = 0; offset < visibleCount; offset++) {
        const index = firstVisible + offset;
        const id = entries[index]?.getAttribute('data-turn-id') || '';
        if (!changedIds && id !== previousInViewIds[offset]) {
            changedIds = previousInViewIds.slice(0, offset);
        }
        changedIds?.push(id);
        if (currentId == undefined && readTurnTop(index + 1) > jumpTarget) {
            currentId = id;
        }
    }
    return {
        inViewIds: changedIds || previousInViewIds,
        currentId,
        isAtEnd: contentBottom <= view.bottom + 1,
    };
}
