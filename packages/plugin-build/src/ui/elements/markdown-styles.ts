import {classMap, css, guard, html, nothing, unsafeHTML} from 'element-vir';
import {micromark} from 'micromark';
import {viraThemeByKeys} from 'vira';
import {endBlockQuotesAtUnquotedLines} from '../../util/markdown-block-quote.js';
import {mapOutsideCodeBlocks, splitTrailingFences} from '../../util/markdown-fence.js';
import {markdownOptions} from '../../util/markdown-options.js';
import {VirAiChatCodeCopy} from './vir-ai-chat-code-copy.element.js';
import {VirAiChatLocalImage} from './vir-ai-chat-local-image.element.js';

const codeBlockPattern = /<pre><code(?: class="language-([^"]*)")?>([\s\S]*?)<\/code><\/pre>/g;

/** Single newlines outside code fences become hard breaks. */
function preserveLineBreaks(text: string) {
    return mapOutsideCodeBlocks(text, (part) => part.replaceAll(/([^\n])\n(?=[^\n])/g, '$1  \n'));
}

const unmarkedTagPattern = /^<(\/?)(?:a|code|pre)[\s>]/;
const whitespaceOnlyPattern = /^\s+$/;

/**
 * Wraps words matching a mark's text, outside links and code. Each mark wraps one word, in order,
 * so a command mention only counted as a message's first word isn't marked again later.
 */
function markWords({
    markupHtml,
    marks,
}: Readonly<{
    markupHtml: string;
    marks: ReadonlyArray<Readonly<ChatMarkdownMark>>;
}>) {
    /** Marks are consumed as they match, so scanning stops once none are left. */
    const marksByText = new Map<
        string,
        Readonly<ChatMarkdownMark> | Set<Readonly<ChatMarkdownMark>>
    >();
    marks.forEach((mark) => {
        const previousMarks = marksByText.get(mark.text);
        if (previousMarks instanceof Set) {
            previousMarks.add(mark);
        } else if (previousMarks !== mark) {
            marksByText.set(
                mark.text,
                previousMarks
                    ? new Set([
                          previousMarks,
                          mark,
                      ])
                    : mark,
            );
        }
    });
    const hasWhitespaceMarks = marks.some(({text}) => whitespaceOnlyPattern.test(text));
    const whitespace = /\s+/g;
    let unmarkedDepth = 0;

    function markWord(word: string) {
        const wordMarks = marksByText.get(word);
        const mark = wordMarks instanceof Set ? wordMarks.values().next().value : wordMarks;
        if (!mark) {
            return word;
        }
        if (wordMarks instanceof Set && wordMarks.size > 1) {
            wordMarks.delete(mark);
        } else {
            marksByText.delete(word);
        }
        return `<mark style="background-color: ${mark.color}; box-shadow: 0 0 0 2px ${mark.color};">${word}</mark>`;
    }

    function markText(part: string) {
        if (unmarkedDepth) {
            return part;
        }
        whitespace.lastIndex = 0;
        let marked = '';
        let offset = 0;
        while (marksByText.size) {
            const gap = whitespace.exec(part);
            if (!gap) {
                return marked + markWord(part.slice(offset));
            }
            marked +=
                markWord(part.slice(offset, gap.index)) +
                (hasWhitespaceMarks ? markWord(gap[0]) : gap[0]);
            offset = whitespace.lastIndex;
        }
        return marked + part.slice(offset);
    }

    let markedHtml = '';
    let offset = 0;
    for (const tag of markupHtml.matchAll(/<[^<>]*>/g)) {
        markedHtml += markText(markupHtml.slice(offset, tag.index)) + tag[0];
        offset = tag.index + tag[0].length;
        if (!marksByText.size) {
            return markedHtml + markupHtml.slice(offset);
        }
        const unmarkedTag = unmarkedTagPattern.exec(tag[0]);
        if (unmarkedTag) {
            unmarkedDepth += unmarkedTag[1] ? -1 : 1;
        }
    }
    return markedHtml + markText(markupHtml.slice(offset));
}

function wrapCodeBlocks(markupHtml: string) {
    if (!markupHtml.includes('<pre><code')) {
        return markupHtml;
    }
    return markupHtml.replaceAll(codeBlockPattern, (_match, language = 'text', code) => {
        return (
            `<div class="chat-markdown-codeblock" data-language="${language}">` +
            `<div class="chat-markdown-codeblock-header"><span>${language}</span>` +
            `<${VirAiChatCodeCopy.tagName}></${VirAiChatCodeCopy.tagName}></div>` +
            `<pre><code>${code}</code></pre></div>`
        );
    });
}

/** An image Micromark rendered whose source is an absolute file path, not a URL. */
const localImagePattern = /<img src="(\/(?!\/)[^"]*)" alt="([^"]*)"(?: title="[^"]*")? \/>/g;
const imagePathEscapePattern = /[&"<]/g;
const imagePathEscapes: Readonly<Record<string, string>> = {
    '&': '&amp;',
    '"': '&quot;',
    '<': '&lt;',
};

function toLocalImageTag({path, altHtml}: Readonly<{path: string; altHtml: string}>) {
    const pathAttribute = path.replace(imagePathEscapePattern, (character) => {
        return imagePathEscapes[character] || character;
    });
    return `<${VirAiChatLocalImage.tagName} path="${pathAttribute}" alt="${altHtml}"></${VirAiChatLocalImage.tagName}>`;
}

/** Micromark percent-encodes a source and escapes it for HTML, so the file path is undone from both. */
function decodeImageSource(source: string) {
    const unescaped = source.replaceAll('&amp;', '&');
    if (!unescaped.includes('%')) {
        return unescaped;
    }
    try {
        return decodeURIComponent(unescaped);
    } catch {
        return unescaped;
    }
}

/** Swaps each image of a local file for a `VirAiChatLocalImage`, which reads it through the server. */
function replaceLocalImages(markupHtml: string) {
    if (!markupHtml.includes('<img src="/')) {
        return markupHtml;
    }
    return markupHtml.replaceAll(localImagePattern, (_match, source: string, altHtml: string) => {
        return toLocalImageTag({
            path: decodeImageSource(source),
            altHtml,
        });
    });
}

/** Shows image files by their absolute paths, in a wrapping row. */
export function renderChatImages(imagePaths: ReadonlyArray<string>) {
    return imagePaths.length
        ? html`
              <div class="chat-images">
                  ${unsafeHTML(
                      imagePaths
                          .map((path) => {
                              return toLocalImageTag({
                                  path,
                                  altHtml: '',
                              });
                          })
                          .join(''),
                  )}
              </div>
          `
        : nothing;
}

/**
 * Styles for `renderChatMarkdown`'s and `renderChatImages`'s output. Include them in the styles of
 * the element that renders it.
 */
export const chatMarkdownStyles = css`
    .chat-images {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
    }

    .chat-markdown {
        width: 100%;
        min-width: 0;
        overflow-wrap: anywhere;
        word-break: break-word;

        &.is-block {
            color: ${viraThemeByKeys.grey.foreground.body.foreground.value};
        }

        & > :first-child {
            margin-top: 0;
        }

        & > :last-child {
            margin-bottom: 0;
        }

        & p,
        & ul,
        & ol,
        & blockquote,
        & pre {
            margin: 0.65rem 0;
        }

        & h1,
        & h2,
        & h3,
        & h4,
        & h5,
        & h6 {
            margin: 1.25rem 0 0.5rem;
            font-weight: 600;
            color: ${viraThemeByKeys.grey.foreground['highest-contrast'].foreground.value};
        }

        & h1 {
            font-size: calc(20em / 14);
        }

        & h2 {
            font-size: calc(18em / 14);
        }

        & h3 {
            font-size: calc(16em / 14);
        }

        & h4,
        & h5,
        & h6 {
            font-size: 1em;
        }

        & h6 {
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        & mark {
            color: inherit;
            border-radius: 4px;
        }

        & ul,
        & ol {
            padding-inline-start: 1.25rem;
        }

        & ul {
            list-style-type: disc;

            & ul {
                list-style-type: circle;

                & ul {
                    list-style-type: square;
                }
            }
        }

        & ol {
            list-style-type: decimal;

            & ol {
                list-style-type: lower-alpha;

                & ol {
                    list-style-type: lower-roman;
                }
            }
        }

        & li + li {
            margin-top: 0.25rem;
        }

        & img {
            display: inline-block;
            max-width: 100%;
        }

        & a {
            text-decoration: none;
            color: ${viraThemeByKeys.blue.foreground.body.foreground.value};

            &:hover,
            &:focus-visible {
                text-decoration: underline;
            }
        }

        & blockquote {
            border-inline-start: 2px solid
                ${viraThemeByKeys.grey.foreground.decoration.foreground.value};
            padding-inline-start: 0.8rem;
        }

        & hr {
            border: none;
            border-top: 1px solid ${viraThemeByKeys.grey.foreground.decoration.foreground.value};
        }

        & table {
            border-collapse: collapse;
            display: block;
            max-width: 100%;
            overflow-x: auto;

            & th,
            & td {
                padding: 4px 10px;
                text-align: start;
                /**
                 * The inherited anywhere / break-word values let the table shrink a column to one
                 * character wide, since they count breaks inside words toward min-content width.
                 * overflow-wrap: break-word only breaks a word that still overflows.
                 */
                overflow-wrap: break-word;
                word-break: normal;
                border: 1px solid ${viraThemeByKeys.grey.foreground.decoration.foreground.value};

                &[align='center'] {
                    text-align: center;
                }

                &[align='right'] {
                    text-align: end;
                }
            }

            & th {
                font-weight: 600;
            }
        }

        & :not(pre) > code {
            font-family: monospace;
            font-size: 0.85em;
            padding: 0.1em 0.35em;
            border-radius: 4px;
            border: 1px solid ${viraThemeByKeys.grey.foreground.decoration.foreground.value};
            background-color: ${viraThemeByKeys.grey['behind-fg']['small-body'].background.value};
        }

        & .chat-markdown-codeblock {
            margin: 0.65rem 0;
            overflow: hidden;
            border-radius: 8px;
            border: 1px solid ${viraThemeByKeys.grey.foreground.decoration.foreground.value};
            background-color: ${viraThemeByKeys.grey['behind-fg']['small-body'].background.value};

            & .chat-markdown-codeblock-header {
                display: flex;
                align-items: center;
                justify-content: space-between;
                padding: 6px 6px 0 12px;
                font-family: monospace;
                font-size: 11px;
                user-select: none;
                color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
            }

            & pre {
                margin: 0;
                padding: 8px 12px 10px;
                overflow-x: auto;
                font-size: 12px;
                font-family: monospace;
            }
        }
    }
`;

/** A word `renderChatMarkdown` highlights, and its CSS background color. */
export type ChatMarkdownMark = {
    text: string;
    color: string;
};

/** Renders Markdown inside the `chat-markdown` root that `chatMarkdownStyles` targets. */
export function renderChatMarkdown({
    text,
    className,
    isInline,
    hasLineBreaks,
    hasLocalImages,
    marks,
}: Readonly<{
    text: string;
    className?: string;
    isInline?: boolean;
    hasLineBreaks?: boolean;
    /**
     * Render images whose source is an absolute path by reading that file from the server host.
     * Only for text the agent wrote: anyone else's text could probe the host's files.
     */
    hasLocalImages?: boolean;
    marks?: ReadonlyArray<Readonly<ChatMarkdownMark>> | undefined;
}>) {
    function renderMarkdownContent() {
        const hasLineFeed = text.includes('\n');
        const quotedText = hasLineFeed
            ? endBlockQuotesAtUnquotedLines(hasLineBreaks ? splitTrailingFences(text) : text)
            : text;
        const renderedHtml = wrapCodeBlocks(
            micromark(
                hasLineFeed && hasLineBreaks ? preserveLineBreaks(quotedText) : quotedText,
                markdownOptions,
            ),
        );
        const markupHtml = hasLocalImages ? replaceLocalImages(renderedHtml) : renderedHtml;
        return unsafeHTML(
            marks?.length
                ? markWords({
                      markupHtml,
                      marks,
                  })
                : markupHtml,
        );
    }

    const dependencies = [
        text,
        hasLineBreaks,
        hasLocalImages,
    ];
    marks?.forEach(({text: markText, color}) => {
        dependencies.push(markText, color);
    });
    return html`
        <div
            class=${classMap({
                'chat-markdown': true,
                'is-block': !isInline,
                ...(className
                    ? {
                          [className]: true,
                      }
                    : {}),
            })}
        >
            ${guard(dependencies, renderMarkdownContent)}
        </div>
    `;
}
