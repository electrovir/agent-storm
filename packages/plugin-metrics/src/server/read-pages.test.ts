import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {readPages} from './read-pages.js';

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
});
