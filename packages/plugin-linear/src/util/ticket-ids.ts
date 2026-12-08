import {getOrSetFromMap} from '@augment-vir/common';

/**
 * A team key, a dash, and a number, as in `ENG-123`. Underscores, slashes, and dashes around it
 * still count as edges, since branch and folder names join words with them.
 */
const ticketIdPattern = /(?<![a-z0-9])([a-z][a-z0-9]*)-(\d+)(?![a-z0-9])/gi;

/** Spares `findTicketIds` from rebuilding the team key set on every call with the same list. */
const teamKeySets = new WeakMap<ReadonlyArray<string>, ReadonlySet<string>>();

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
    if (!teamKeys.length) {
        return [];
    }
    /** Builds the team key set only once a name has a candidate, and skips a flatMap array per name. */
    const ticketIds = new Set<string>();
    let knownTeamKeys: ReadonlySet<string> | undefined;
    names.forEach((name) => {
        if (!name.includes('-')) {
            return;
        }
        for (const match of name.matchAll(ticketIdPattern)) {
            knownTeamKeys ??= getOrSetFromMap(teamKeySets, teamKeys, () => new Set(teamKeys));
            const teamKey = String(match[1]).toUpperCase();
            if (knownTeamKeys.has(teamKey)) {
                ticketIds.add(`${teamKey}-${match[2]}`);
            }
        }
    });
    return [...ticketIds];
}

/**
 * Matches names that contain exactly `identifier` as a ticket id, with the same edge rules as
 * {@link findTicketIds}. Undefined when `identifier` is not an upper-case ticket id of one of
 * `teamKeys`.
 */
export function createTicketIdMatcher({
    identifier,
    teamKeys,
}: Readonly<{
    identifier: string;
    teamKeys: ReadonlyArray<string>;
}>) {
    const ticket = identifier.matchAll(ticketIdPattern).next().value;
    if (
        !ticket ||
        ticket[0].toUpperCase() !== identifier ||
        !teamKeys.includes(String(ticket[1]).toUpperCase())
    ) {
        return undefined;
    }
    return (name: string | null | undefined) => {
        if (!name) {
            return false;
        }
        for (const match of name.matchAll(ticketIdPattern)) {
            if (match[0].toUpperCase() === identifier) {
                return true;
            }
        }
        return false;
    };
}
