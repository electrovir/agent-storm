import {type PartialWithUndefined} from '@augment-vir/common';

/** Reads a paginated list's pages, first page first, until its last page or `maxPageCount` pages. */
export function readPages<Page>({
    readPage,
    findNextCursor,
    cursor,
    maxPageCount,
}: Readonly<
    {
        readPage: (cursor: string | undefined) => Promise<Page>;
        /** Undefined after the last page. */
        findNextCursor: (page: Readonly<Page>) => string | undefined;
    } & PartialWithUndefined<{
        cursor: string;
        /** Unlimited when unset. */
        maxPageCount: number;
    }>
>) {
    const seenCursors = new Set<string | undefined>();

    async function readFrom(pageCursor: string | undefined): Promise<Page[]> {
        /** Recursion is why this has a return type. */
        if (seenCursors.has(pageCursor)) {
            throw new Error('The service repeated a pagination cursor.');
        }
        seenCursors.add(pageCursor);
        const page = await readPage(pageCursor);
        const nextCursor = findNextCursor(page);
        return [
            page,
            ...(nextCursor && (maxPageCount == undefined || seenCursors.size < maxPageCount)
                ? await readFrom(nextCursor)
                : []),
        ];
    }

    return readFrom(cursor);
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
