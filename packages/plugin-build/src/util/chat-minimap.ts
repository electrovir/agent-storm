import {check} from '@augment-vir/assert';
import {createArray, filterMap, getOrSetFromMap} from '@augment-vir/common';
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

/** Skips re-trimming and clipping the same assistant message on every turn rebuild. */
const replyTextByItem = new WeakMap<Readonly<ThreadItem>, string>();
/** Reuses a turn object while its user message, id, and reply text are unchanged. */
const turnsByUserItem = new WeakMap<Readonly<ThreadItem>, Readonly<MinimapTurn>>();

function clipMinimapPreview(text: string) {
    return text.trim().slice(0, maxPreviewSourceLength);
}

function findMinimapReplyText({
    items,
    startIndex,
    endIndex,
}: Readonly<{
    items: ReadonlyArray<Readonly<ThreadItem>>;
    startIndex: number;
    endIndex: number;
}>) {
    /** Walks back in place because a slice per turn would copy the whole turn of a large chat. */
    for (let index = endIndex - 1; index >= startIndex; index--) {
        const item = items[index];
        const text =
            item?.kind === ThreadItemKind.AssistantMessage
                ? getOrSetFromMap(replyTextByItem, item, () => clipMinimapPreview(item.text))
                : '';
        if (text) {
            return text;
        }
    }
    return '';
}

/** A minimap entry for each user message in `items`, in timeline order. */
export function buildMinimapTurns(items: ReadonlyArray<Readonly<ThreadItem>>) {
    const userIndexes = filterMap(
        items,
        (item, index) => {
            return item.kind === ThreadItemKind.UserMessage ? index : undefined;
        },
        check.isDefined,
    );

    return userIndexes.map((itemIndex, turnIndex) => {
        const userItem = items[itemIndex];
        const id = userItem?.id || '';
        const replyText = findMinimapReplyText({
            items,
            startIndex: itemIndex + 1,
            endIndex: userIndexes[turnIndex + 1] ?? items.length,
        });
        const previousTurn = userItem && turnsByUserItem.get(userItem);
        if (previousTurn?.id === id && previousTurn.replyText === replyText) {
            return previousTurn;
        }

        const turn = {
            id,
            userText: previousTurn
                ? previousTurn.userText
                : userItem
                  ? clipMinimapPreview(stripMessageAttachments(userItem.text))
                  : '',
            replyText,
        };
        if (userItem) {
            turnsByUserItem.set(userItem, turn);
        }
        return turn;
    });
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

/** Entries are in vertical layout order. The last turn ends at `contentBottom`. */
export function getMinimapViewport({
    entries,
    view,
    contentBottom,
    jumpOffset,
}: Readonly<{
    entries: ArrayLike<
        Readonly<{
            dataset: HTMLElement['dataset'];
            getBoundingClientRect(): Pick<DOMRectReadOnly, 'top'>;
        }>
    >;
    view: Readonly<Pick<DOMRectReadOnly, 'top' | 'bottom'>>;
    contentBottom: number;
    jumpOffset: number;
}>) {
    function readTurnBottom(index: number) {
        return entries[index + 1]?.getBoundingClientRect().top ?? contentBottom;
    }

    /**
     * The search's last probe that returns false is `firstVisible`, so its bottom is kept to save
     * another layout read.
     */
    let firstVisibleBottom = contentBottom;
    const firstVisible = findTurnBoundary(entries.length, (index) => {
        const bottom = readTurnBottom(index);
        if (bottom <= view.top) {
            return true;
        }
        firstVisibleBottom = bottom;
        return false;
    });
    const afterVisible = findTurnBoundary(entries.length, (index) => {
        return (entries[index]?.getBoundingClientRect().top ?? contentBottom) < view.bottom;
    });
    const inViewIds = createArray(Math.max(0, afterVisible - firstVisible), (offset) => {
        return entries[firstVisible + offset]?.dataset.turnId || '';
    });
    const currentIndex = inViewIds.findIndex((_id, index) => {
        const turnBottom = index ? readTurnBottom(firstVisible + index) : firstVisibleBottom;
        return turnBottom > view.top + jumpOffset;
    });
    return {
        inViewIds,
        currentId: inViewIds[currentIndex],
        isAtEnd: contentBottom <= view.bottom + 1,
    };
}
