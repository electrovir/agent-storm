import {describe, itCases} from '@augment-vir/test';
import {readFileLinkPath} from './file-link.js';

describe(readFileLinkPath.name, () => {
    itCases(readFileLinkPath, [
        {
            it: 'reads a path relative to the folder',
            input: '.not-committed/report/showcase.html',
            expect: '.not-committed/report/showcase.html',
        },
        {
            it: 'decodes an absolute path',
            input: '/repos/example/photo%20comparison.jpg',
            expect: '/repos/example/photo comparison.jpg',
        },
        {
            it: 'reads a file URL',
            input: 'file:///repos/example/report.md',
            expect: '/repos/example/report.md',
        },
        {
            it: 'leaves off a line number',
            input: 'docs/notes.md:12:4',
            expect: 'docs/notes.md',
        },
        {
            it: 'leaves off a line anchor',
            input: '~/notes.md#L12',
            expect: '~/notes.md',
        },
        {
            it: 'skips a web URL',
            input: 'https://example.com/report.html',
            expect: undefined,
        },
        {
            it: 'skips a protocol-relative URL',
            input: '//example.com/report.html',
            expect: undefined,
        },
        {
            it: 'skips an anchor in the page',
            input: '#user-content-fn-1',
            expect: undefined,
        },
    ]);
});
