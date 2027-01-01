import {type Options} from 'micromark';
import {gfm, gfmHtml} from 'micromark-extension-gfm';

export const markdownOptions = {
    extensions: [
        gfm(),
    ],
    htmlExtensions: [
        gfmHtml(),
        {
            enter: {
                /**
                 * Same as micromark@4.0.3's own handler, plus clearing `slurpAllLineEndings`. A
                 * tight list item's paragraph sets it, and micromark clears it on entering most
                 * blocks but not fenced code, so a fence right below that paragraph renders with
                 * every line joined.
                 */
                codeFenced() {
                    this.setData('slurpAllLineEndings');
                    this.lineEndingIfNeeded();
                    this.tag('<pre><code');
                    this.setData('fencesCount', 0);
                },
            },
        },
    ],
} satisfies Options;
