import {ViewerFileType} from '@agent-storm/common';
import {micromark} from 'micromark';
import {gfm, gfmHtml} from 'micromark-extension-gfm';

/**
 * All frames lack `allow-same-origin`, which gives them an opaque origin: nothing inside can read
 * the app's storage, send its bearer token, or call its API. An HTML file may run scripts, since AI
 * written pages are often interactive. Markdown and table documents never need them, and a table
 * has no links to open either.
 */
export const viewerFrameSandboxes: Readonly<
    Record<
        ViewerFileType.Html | ViewerFileType.Markdown | ViewerFileType.Csv | ViewerFileType.Tsv,
        string
    >
> = {
    [ViewerFileType.Html]: 'allow-scripts',
    [ViewerFileType.Markdown]: 'allow-popups allow-popups-to-escape-sandbox',
    [ViewerFileType.Csv]: '',
    [ViewerFileType.Tsv]: '',
};

/**
 * Decodes the base64 the server sends. `atob` yields one character per byte, so the bytes are
 * rebuilt before any text decoding.
 */
export function decodeBase64Bytes(contentBase64: string) {
    const binary = atob(contentBase64);
    const bytes = new Uint8Array(binary.length);
    /** The mapped `Uint8Array.from` collects the entire string iterator before writing bytes. */
    for (let index = 0; index < binary.length; index++) {
        bytes[index] = binary.codePointAt(index) ?? 0;
    }
    return bytes;
}

export function decodeBase64Text(contentBase64: string) {
    return new TextDecoder().decode(decodeBase64Bytes(contentBase64));
}

/**
 * A whole HTML document for a Markdown file. `micromark` escapes raw HTML in the Markdown and drops
 * link and image URLs whose protocol isn't a web one, but the result still belongs in a script-less
 * sandboxed frame instead of the app's own page: that frame is what makes the output safe, and this
 * only keeps it from being unsafe by default.
 */
export function buildMarkdownDocument(markdown: string) {
    return [
        '<!doctype html><meta charset="utf-8"><base target="_blank">',
        '<style>',
        ':root{color-scheme:light dark}',
        'body{font:14px/1.5 system-ui,sans-serif;max-width:800px;margin:0 auto;padding:16px}',
        'img{max-width:100%}',
        'pre,code{font-family:ui-monospace,monospace;font-size:13px}',
        'pre{overflow:auto;padding:12px;border-radius:6px;background:rgba(128,128,128,0.15)}',
        'code{background:rgba(128,128,128,0.15);padding:0 4px;border-radius:3px}',
        'pre code{background:none;padding:0}',
        'blockquote{margin-left:0;padding-left:12px;border-left:3px solid rgba(128,128,128,0.4)}',
        'table{border-collapse:collapse;display:block;overflow:auto}',
        'th,td{padding:4px 10px;border:1px solid rgba(128,128,128,0.4)}',
        '</style>',
        micromark(markdown, {
            extensions: [
                gfm(),
            ],
            htmlExtensions: [
                gfmHtml(),
            ],
        }),
    ].join('');
}

const tableDelimiters: Readonly<Record<ViewerFileType.Csv | ViewerFileType.Tsv, string>> = {
    [ViewerFileType.Csv]: ',',
    [ViewerFileType.Tsv]: '\t',
};

/**
 * Splits CSV or TSV text into rows of cells. Both follow RFC 4180 quoting, as spreadsheet apps
 * write TSV that way too: a quoted cell may hold separators, line breaks, and doubled quotes.
 * Malformed quoting is kept as text instead of failing, and blank lines are dropped.
 */
export function parseTable({
    text,
    fileType,
}: Readonly<{text: string; fileType: ViewerFileType.Csv | ViewerFileType.Tsv}>) {
    const content = text.startsWith('﻿') ? text.slice(1) : text;
    const rows: string[][] = [];
    let row: string[] = [];
    let cell = '';
    let isQuoted = false;
    for (let index = 0; index < content.length; index++) {
        const character = content.charAt(index);
        if (isQuoted) {
            if (character !== '"') {
                cell += character;
            } else if (content.charAt(index + 1) === '"') {
                cell += '"';
                index++;
            } else {
                isQuoted = false;
            }
        } else if (character === '"' && !cell) {
            isQuoted = true;
        } else if (character === tableDelimiters[fileType]) {
            row.push(cell);
            cell = '';
        } else if (character === '\n' || character === '\r') {
            if (character === '\r' && content.charAt(index + 1) === '\n') {
                index++;
            }
            rows.push([
                ...row,
                cell,
            ]);
            row = [];
            cell = '';
        } else {
            cell += character;
        }
    }
    if (cell || row.length) {
        rows.push([
            ...row,
            cell,
        ]);
    }
    return rows.filter((cells) => cells.length > 1 || cells[0]);
}

function buildTableRow(cells: ReadonlyArray<string>, cellTag: 'th' | 'td') {
    return `<tr>${cells
        .map((cell) => {
            const escaped = cell.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
            return `<${cellTag}>${escaped}</${cellTag}>`;
        })
        .join('')}</tr>`;
}

/**
 * A whole HTML document showing a CSV or TSV file as a table, with its first row as the header.
 * Cells are escaped, so their text never becomes markup.
 */
export function buildTableDocument(
    params: Readonly<{text: string; fileType: ViewerFileType.Csv | ViewerFileType.Tsv}>,
) {
    const [
        header = [],
        ...body
    ] = parseTable(params);
    return [
        '<!doctype html><meta charset="utf-8">',
        '<style>',
        ':root{color-scheme:light dark}',
        'body{font-family:system-ui,sans-serif;font-size:13px;margin:0}',
        'table{border-collapse:separate;border-spacing:0}',
        'th,td{padding:4px 10px;text-align:left;vertical-align:top;white-space:pre-wrap;border-right:1px solid rgba(128,128,128,0.3);border-bottom:1px solid rgba(128,128,128,0.3)}',
        'th{position:sticky;top:0;background:Canvas;font-weight:600;border-bottom-color:rgba(128,128,128,0.6)}',
        'tbody tr:nth-child(even){background:rgba(128,128,128,0.08)}',
        '</style>',
        '<table><thead>',
        buildTableRow(header, 'th'),
        '</thead><tbody>',
        ...body.map((cells) => buildTableRow(cells, 'td')),
        '</tbody></table>',
    ].join('');
}
