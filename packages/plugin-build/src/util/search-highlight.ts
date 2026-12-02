import {findSubstringIndexes} from '@augment-vir/common';

/** The lowercase words of a search query, which must each match somewhere. */
export function splitSearchTerms(searchQuery: string) {
    return searchQuery.toLowerCase().split(/\s+/).filter(Boolean);
}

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
    const matches = searchTerms.flatMap((term) => {
        return findSubstringIndexes({
            searchIn: text,
            searchFor: term,
            caseSensitive: false,
            includeLength: true,
        });
    });
    return text
        .split('')
        .reduce<Array<{text: string; isMatch: boolean}>>((runs, character, characterIndex) => {
            const isMatch = matches.some(({index, length}) => {
                return characterIndex >= index && characterIndex < index + length;
            });
            const lastRun = runs.at(-1);
            return lastRun?.isMatch === isMatch
                ? [
                      ...runs.slice(0, -1),
                      {
                          text: lastRun.text + character,
                          isMatch,
                      },
                  ]
                : [
                      ...runs,
                      {
                          text: character,
                          isMatch,
                      },
                  ];
        }, []);
}
