import {mapOutsideCodeBlocks} from './markdown-fence.js';

/**
 * Ends each block quote at the first line that doesn't start with `>`, like Slack, instead of
 * CommonMark's lazy continuation that pulls that line into the quote.
 */
export function endBlockQuotesAtUnquotedLines(text: string) {
    if (!text.includes('>')) {
        return text;
    }
    return mapOutsideCodeBlocks(text, (part) => {
        return part.replaceAll(/^([ \t]*>.*)\n(?=[ \t]*[^\s>])/gm, '$1\n\n');
    });
}
