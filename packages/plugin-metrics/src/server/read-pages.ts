import {type PartialWithUndefined} from '@augment-vir/common';

/** Reads a paginated list's pages, first page first, until its last page or `maxPageCount` pages. */
export async function readPages<Page>({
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
>): Promise<Page[]> {
    /** Recursion is why this has a return type. */
    const page = await readPage(cursor);
    const nextCursor = findNextCursor(page);
    const remainingPageCount = maxPageCount == undefined ? undefined : maxPageCount - 1;
    return [
        page,
        ...(nextCursor && (remainingPageCount == undefined || remainingPageCount > 0)
            ? await readPages({
                  readPage,
                  findNextCursor,
                  cursor: nextCursor,
                  maxPageCount: remainingPageCount,
              })
            : []),
    ];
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
    return (hasMore && cursor) || undefined;
}
