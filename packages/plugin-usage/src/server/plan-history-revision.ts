/**
 * Whether the client's copy of the plan history is out of date. A client that has never read the
 * history has no known revision, so it always gets it.
 */
export function isPlanHistoryStale({
    knownRevision,
    currentRevision,
}: Readonly<{
    knownRevision: string | null | undefined;
    currentRevision: string;
}>) {
    return knownRevision !== currentRevision;
}
