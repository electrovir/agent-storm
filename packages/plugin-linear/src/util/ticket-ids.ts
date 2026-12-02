import {removeDuplicates} from '@augment-vir/common';

/**
 * A team key, a dash, and a number, as in `ENG-123`. Underscores, slashes, and dashes around it
 * still count as edges, since branch and folder names join words with them.
 */
const ticketIdPattern = /(?<![a-z0-9])([a-z][a-z0-9]*)-(\d+)(?![a-z0-9])/gi;

/** Splits an identifier such as `ENG-123` into its team key and number. */
export function parseTicketId(identifier: string) {
    const match = [
        ...identifier.trim().matchAll(ticketIdPattern),
    ][0];
    if (!match || match[0] !== identifier.trim()) {
        return undefined;
    }
    return {
        teamKey: String(match[1]).toUpperCase(),
        number: Number(match[2]),
    };
}

/**
 * Every Linear ticket id in `names`, in upper case and in order of first appearance. Only ids whose
 * team key is one of `teamKeys` count, so text like `release-2024` is skipped.
 */
export function findTicketIds({
    names,
    teamKeys,
}: Readonly<{
    names: ReadonlyArray<string>;
    teamKeys: ReadonlyArray<string>;
}>) {
    const ticketIds = names.flatMap((name) => {
        return [
            ...name.matchAll(ticketIdPattern),
        ].flatMap((match) => {
            const teamKey = String(match[1]).toUpperCase();
            return teamKeys.includes(teamKey)
                ? [
                      `${teamKey}-${match[2]}`,
                  ]
                : [];
        });
    });
    return removeDuplicates(ticketIds);
}
