import {micromark} from 'micromark';
import {gfm, gfmHtml} from 'micromark-extension-gfm';

/**
 * A CloudWatch text widget's Markdown as HTML that is safe to insert: raw HTML in it is escaped.
 * CloudWatch's button links (`[button:Label](url)` and `[button:primary:Label](url)`) render as
 * plain links, and every link opens in a new tab.
 */
export function toMarkdownHtml(markdown: string) {
    return micromark(markdown.replaceAll(/\[button:(?:primary:)?/g, '['), {
        extensions: [
            gfm(),
        ],
        htmlExtensions: [
            gfmHtml(),
        ],
    }).replaceAll('<a href=', '<a target="_blank" rel="noreferrer" href=');
}
