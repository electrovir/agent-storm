import {escapeStringForRegExp} from '@augment-vir/common';
import {html} from 'element-vir';

const searchTermPattern = /\S+/g;

/** The lowercase words of a search query, which must each match somewhere. */
export function splitSearchTerms(searchQuery: string): string[] {
    return searchQuery.toLowerCase().match(searchTermPattern) || [];
}

/**
 * Reuses compiled RegExps across calls with the same term list, and the match loop below builds
 * runs in one pass, so a long text isn't re-scanned or re-split per character.
 */
const patternsByTermList = new WeakMap<
    ReadonlyArray<string>,
    Readonly<{term: string; pattern: RegExp}>[]
>();

/**
 * Splits `text` into consecutive runs that are or aren't part of a match for one of `searchTerms`,
 * ignoring case. Overlapping and adjacent matches join into one run.
 *
 * @example
 *
 * ```ts
 * splitSearchMatches({text: 'Fix login', searchTerms: ['log']});
 * // [{text: 'Fix ', isMatch: false}, {text: 'log', isMatch: true}, {text: 'in', isMatch: false}]
 * ```
 */
export function splitSearchMatches({
    text,
    searchTerms,
}: Readonly<{
    text: string;
    searchTerms: ReadonlyArray<string>;
}>) {
    const runs: {
        text: string;
        isMatch: boolean;
    }[] = [];
    let runStart = 0;
    let matchEnd = 0;

    function appendRun(end: number, isMatch: boolean) {
        if (runStart < end) {
            runs.push({
                text: text.slice(runStart, end),
                isMatch,
            });
            runStart = end;
        }
    }

    function appendGap(index: number) {
        if (index > matchEnd) {
            appendRun(matchEnd, true);
            appendRun(index, false);
        }
    }

    const matches: {index: number; length: number}[] | undefined =
        searchTerms.length > 1 ? [] : undefined;
    if (searchTerms.length && text) {
        const cachedPatterns = patternsByTermList.get(searchTerms);
        const patterns = cachedPatterns || [];
        if (!cachedPatterns) {
            patternsByTermList.set(searchTerms, patterns);
        } else if (patterns.length > searchTerms.length) {
            patterns.length = searchTerms.length;
        }
        searchTerms.forEach((term, termIndex) => {
            if (!term) {
                return;
            }
            const cached = patterns[termIndex];
            const pattern =
                cached?.term === term
                    ? cached.pattern
                    : new RegExp(escapeStringForRegExp(term), 'gi');
            if (pattern !== cached?.pattern) {
                patterns[termIndex] = {
                    term,
                    pattern,
                };
            }
            pattern.lastIndex = 0;
            for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
                if (matches) {
                    matches.push({
                        index: match.index,
                        length: match[0].length,
                    });
                } else {
                    appendGap(match.index);
                    matchEnd = match.index + match[0].length;
                }
            }
        });
    }

    if (matches) {
        if (matches.length > 1) {
            matches.sort((first, second) => first.index - second.index);
        }
        matches.forEach(({index, length}) => {
            appendGap(index);
            matchEnd = Math.max(matchEnd, index + length);
        });
    }
    appendRun(matchEnd, true);
    appendRun(text.length, false);
    return runs;
}

/** Renders `text` with each run matching one of `searchTerms` wrapped in a `<mark>`. */
export function renderHighlighted({
    text,
    searchTerms,
}: Readonly<{
    text: string;
    searchTerms: ReadonlyArray<string>;
}>) {
    if (!text || !searchTerms.length) {
        return text;
    }
    const runs = splitSearchMatches({
        text,
        searchTerms,
    });
    if (runs.length === 1 && !runs[0]?.isMatch) {
        return text;
    }
    return runs.map(({text: runText, isMatch}) => {
        // prettier-ignore
        return isMatch ? html`<mark>${runText}</mark>` : runText;
    });
}
