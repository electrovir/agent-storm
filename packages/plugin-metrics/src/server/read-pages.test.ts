import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {findNextPageCursor, readPages} from './read-pages.js';

const pages: Readonly<
    Record<
        string,
        {
            items: string[];
            next: string | undefined;
        }
    >
> = {
    first: {
        items: [
            'a',
        ],
        next: 'second',
    },
    second: {
        items: [
            'b',
        ],
        next: 'third',
    },
    third: {
        items: [
            'c',
        ],
        next: undefined,
    },
};

function readTestPage(cursor: string | undefined) {
    return Promise.resolve(pages[cursor || 'first']);
}

describe(readPages.name, () => {
    it('reads until the last page', async () => {
        const read = await readPages({
            readPage: readTestPage,
            findNextCursor(page) {
                return page?.next;
            },
        });
        assert.deepEquals(
            read.flatMap((page) => page?.items || []),
            [
                'a',
                'b',
                'c',
            ],
        );
    });
    it('stops at the page cap', async () => {
        const read = await readPages({
            readPage: readTestPage,
            findNextCursor(page) {
                return page?.next;
            },
            maxPageCount: 2,
        });
        assert.deepEquals(
            read.flatMap((page) => page?.items || []),
            [
                'a',
                'b',
            ],
        );
    });
    it('rejects a cursor cycle before requesting a page again', async () => {
        const requestedCursors = new Set<string | undefined>();
        await assert.throws(
            () => {
                return readPages({
                    cursor: 'first',
                    readPage(cursor) {
                        if (requestedCursors.has(cursor)) {
                            throw new Error('Fetched the same page twice.');
                        }
                        requestedCursors.add(cursor);
                        return Promise.resolve(cursor === 'first' ? 'second' : 'first');
                    },
                    findNextCursor(nextCursor) {
                        return nextCursor;
                    },
                });
            },
            {
                matchMessage: 'The service repeated a pagination cursor.',
            },
        );
        assert.deepEquals(
            [...requestedCursors],
            [
                'first',
                'second',
            ],
        );
    });
});

describe(findNextPageCursor.name, () => {
    it('requires a cursor when the response has more pages', () => {
        [
            undefined,
            null,
            '',
        ].forEach((cursor) => {
            assert.throws(
                () => {
                    return findNextPageCursor({
                        hasMore: true,
                        cursor,
                    });
                },
                {
                    matchMessage: 'The service omitted the cursor for the next page.',
                },
            );
        });
    });
});
