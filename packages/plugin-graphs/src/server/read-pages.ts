import {type MaybePromise, type PartialWithUndefined} from '@augment-vir/common';

type PaginationOptions = PartialWithUndefined<{
    cursor: string;
    /** Unlimited when unset. */
    maxPageCount: number;
}>;

/** Reads a paginated list's pages, first page first, until its last page or `maxPageCount` pages. */
export async function readPages<Page>({
    readPage,
    findNextCursor,
    ...pagination
}: Readonly<
    {
        readPage: (cursor: string | undefined) => Promise<Page>;
        /** Undefined after the last page. */
        findNextCursor: (page: Readonly<Page>) => string | undefined;
    } & PaginationOptions
>) {
    const pages: Page[] = [];
    await followPageCursors({
        ...pagination,
        async readNextCursor(cursor) {
            const page = await readPage(cursor);
            pages.push(page);
            return findNextCursor(page);
        },
    });
    return pages;
}

export async function followPageCursors({
    readNextCursor,
    cursor,
    maxPageCount,
}: Readonly<
    {
        readNextCursor: (cursor: string | undefined) => MaybePromise<string | undefined>;
    } & PaginationOptions
>) {
    const seenCursors = new Set<string | undefined>();
    let pageCursor = cursor;

    do {
        if (seenCursors.has(pageCursor)) {
            throw new Error('The service repeated a pagination cursor.');
        }
        seenCursors.add(pageCursor);
        pageCursor = await readNextCursor(pageCursor);
    } while (pageCursor && (maxPageCount == undefined || seenCursors.size < maxPageCount));
}

/**
 * The cursor of the page after `page`, for vendor APIs that report `has_more` and give the next
 * page's cursor in a field. Undefined on the last page.
 */
export function findNextPageCursor({
    hasMore,
    cursor,
}: Readonly<{
    hasMore: boolean;
    cursor: string | null | undefined;
}>) {
    if (hasMore && cursor) {
        return cursor;
    } else if (hasMore) {
        throw new Error('The service omitted the cursor for the next page.');
    } else {
        return undefined;
    }
}
