import {type Options} from 'micromark';
import {gfm, gfmHtml} from 'micromark-extension-gfm';

export const markdownOptions = {
    extensions: [
        gfm(),
    ],
    htmlExtensions: [
        gfmHtml(),
    ],
} satisfies Options;
