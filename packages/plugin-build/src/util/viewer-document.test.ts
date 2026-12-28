import {ViewerFileType} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {
    buildMarkdownDocument,
    buildTableDocument,
    decodeBase64Text,
    parseTableRows,
} from './viewer-document.js';

describe(buildMarkdownDocument.name, () => {
    it('renders Markdown to HTML', () => {
        assert.strictEquals(buildMarkdownDocument('# Title').includes('<h1>Title</h1>'), true);
    });

    it('renders GFM tables', () => {
        assert.strictEquals(
            buildMarkdownDocument('| a | b |\n| --- | --- |\n| 1 | 2 |').includes('<td>1</td>'),
            true,
        );
    });

    it('escapes raw HTML and drops script URLs', () => {
        const document = buildMarkdownDocument(
            '<script>alert(1)</script>\n\n[click](javascript:alert(1))',
        );
        assert.deepEquals(
            [
                document.includes('<script>alert'),
                document.includes('javascript:'),
            ],
            [
                false,
                false,
            ],
        );
    });
});

describe(parseTableRows.name, () => {
    it('handles quoted commas, line breaks, and doubled quotes', () => {
        assert.deepEquals(
            Array.from(
                parseTableRows({
                    text: '﻿a,b\r\n"x, y","say ""hi"""\r\n"two\nlines",\r\n',
                    fileType: ViewerFileType.Csv,
                }),
            ),
            [
                [
                    'a',
                    'b',
                ],
                [
                    'x, y',
                    'say "hi"',
                ],
                [
                    'two\nlines',
                    '',
                ],
            ],
        );
    });

    it('keeps a stray quote as text and drops blank lines', () => {
        assert.deepEquals(
            Array.from(
                parseTableRows({
                    text: 'ab"c,d\n\ne',
                    fileType: ViewerFileType.Csv,
                }),
            ),
            [
                [
                    'ab"c',
                    'd',
                ],
                [
                    'e',
                ],
            ],
        );
    });

    it('splits TSV on tabs, leaving commas in cells', () => {
        assert.deepEquals(
            Array.from(
                parseTableRows({
                    text: 'a\tb, c\n"x\ty"\t1\n',
                    fileType: ViewerFileType.Tsv,
                }),
            ),
            [
                [
                    'a',
                    'b, c',
                ],
                [
                    'x\ty',
                    '1',
                ],
            ],
        );
    });
});

describe(buildTableDocument.name, () => {
    it('puts the first row in the header and escapes cells', () => {
        const document = buildTableDocument({
            text: 'name,note\nAda,<script>alert(1)</script>',
            fileType: ViewerFileType.Csv,
        });
        assert.deepEquals(
            [
                document.includes('<thead><tr><th>name</th><th>note</th></tr></thead>'),
                document.includes('<td>&lt;script>alert(1)&lt;/script></td>'),
            ],
            [
                true,
                true,
            ],
        );
    });
});

describe(decodeBase64Text.name, () => {
    it('decodes UTF-8 text', () => {
        assert.strictEquals(decodeBase64Text(btoa('cafÃ©')), 'café');
    });
});
