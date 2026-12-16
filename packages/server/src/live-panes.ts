import {PaneKind} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {
    extractErrorMessage,
    filterMap,
    log,
    wait,
    wrapInTry,
    type Overwrite,
    type SelectFrom,
} from '@augment-vir/common';
import {writeFileAtomically} from 'agent-storm-util';
import {convertDuration, type AnyDuration} from 'date-vir';
import {readFile} from 'node:fs/promises';
import {defineShape, parseJsonWithShape} from 'object-shape-tester';
import {livePanesPath} from './file-paths.js';
import {spawnPane} from './pane-launch.js';
import {getAllLivePaneSessions} from './pty.js';
import {hasFolderSession} from './sessions.js';

/**
 * `kind` is any string because a file saved by an earlier version can name a pane kind that no
 * longer exists, and one such pane failing the shape would drop every pane in the file.
 */
const recordedPaneShape = defineShape({
    folder: '',
    kind: '',
    sessionId: '',
});
const recordedPanesShape = defineShape({
    panes: [recordedPaneShape],
});

export type LivePane = Overwrite<
    typeof recordedPaneShape.runtimeType,
    {
        kind: PaneKind;
    }
>;

type PaneId = SelectFrom<LivePane, {folder: true; kind: true; sessionId: true}>;

export type TrackedPane = PaneId & {
    /** When the pane was first seen gone. Undefined while it is running. */
    goneSinceMs: number | undefined;
};

/**
 * How long a pane is still remembered as running after it stops. A shutdown or reboot kills the
 * panes moments before it kills this server, and forgetting them in that gap would leave nothing to
 * restore.
 */
const stoppedGracePeriod = {
    milliseconds: 30_000,
} as const satisfies AnyDuration;

/**
 * Compares the fields directly, not by iterating the recorded shape's keys, because it runs on
 * every pass over the live panes. It must list the same fields as `recordedPaneShape` and
 * {@link paneKey}.
 */
function haveSamePaneOrder({
    first,
    second,
    requireRunning,
}: Readonly<{
    first: ReadonlyArray<Readonly<PaneId>>;
    second: ReadonlyArray<Readonly<TrackedPane>>;
    requireRunning?: boolean | undefined;
}>) {
    return (
        first.length === second.length &&
        first.every((pane, index) => {
            const secondPane = second[index];
            return (
                check.isDefined(secondPane) &&
                pane.folder === secondPane.folder &&
                check.strictEquals(pane.kind, secondPane.kind) &&
                pane.sessionId === secondPane.sessionId &&
                (!requireRunning || secondPane.goneSinceMs == undefined)
            );
        })
    );
}

function paneKey({folder, kind, sessionId}: Readonly<PaneId>) {
    return JSON.stringify([
        folder,
        kind,
        sessionId,
    ]);
}

/**
 * The next list of panes to restore: every running pane, plus each tracked pane that hasn't been
 * gone for the whole grace period.
 */
export function trackLivePanes({
    tracked,
    live,
    nowMs,
}: Readonly<{
    tracked: ReadonlyArray<Readonly<TrackedPane>>;
    live: ReadonlyArray<Readonly<LivePane>>;
    nowMs: number;
}>) {
    if (
        haveSamePaneOrder({
            first: live,
            second: tracked,
            requireRunning: true,
        })
    ) {
        return tracked;
    }
    const liveKeys = new Set<string>();
    const livePanes = live.map((pane) => {
        const key = paneKey(pane);
        liveKeys.add(key);
        return {
            pane,
            key,
        };
    });
    const trackedKeys = new Set<string>();
    const nextTracked = filterMap(
        tracked,
        (pane) => {
            const key = liveKeys.size ? paneKey(pane) : undefined;
            if (key != undefined) {
                trackedKeys.add(key);
            }
            const goneSinceMs =
                key != undefined && liveKeys.has(key) ? undefined : (pane.goneSinceMs ?? nowMs);
            const shouldKeepPane =
                goneSinceMs == undefined || nowMs - goneSinceMs < stoppedGracePeriod.milliseconds;
            if (!shouldKeepPane) {
                return undefined;
            }
            return goneSinceMs === pane.goneSinceMs
                ? pane
                : {
                      ...pane,
                      goneSinceMs,
                  };
        },
        check.isDefined,
    );
    livePanes.forEach(({pane, key}) => {
        if (!trackedKeys.has(key)) {
            /** Appends to the array already built above, not a second array to concatenate. */
            nextTracked.push({
                folder: pane.folder,
                kind: pane.kind,
                sessionId: pane.sessionId,
                goneSinceMs: undefined,
            });
        }
    });
    return nextTracked;
}

/** What gets saved: every tracked pane, without its tracking state. */
export function toRecordedPanes(tracked: ReadonlyArray<Readonly<TrackedPane>>) {
    return tracked.map((pane): LivePane => {
        return {
            folder: pane.folder,
            kind: pane.kind,
            sessionId: pane.sessionId,
        };
    });
}

/** The panes a saved live panes file lists, skipping any whose kind no longer exists. */
export function parseRecordedPanes(contents: string) {
    const panes =
        wrapInTry(() => parseJsonWithShape(contents, recordedPanesShape), {
            fallbackValue: undefined,
        })?.panes || [];
    return filterMap(
        panes,
        (pane) => {
            if (check.isEnumValue(pane.kind, PaneKind)) {
                return {
                    folder: pane.folder,
                    kind: pane.kind,
                    sessionId: pane.sessionId,
                };
            }
            return undefined;
        },
        check.isDefined,
    );
}

async function readRecordedPanes() {
    return parseRecordedPanes(await readFile(livePanesPath, 'utf8').catch(() => ''));
}

/** Starts each recorded pane that isn't running and whose tab still exists. */
async function restorePanes({
    panes,
    live,
}: Readonly<{
    panes: ReadonlyArray<Readonly<LivePane>>;
    live: ReadonlyArray<Readonly<LivePane>>;
}>) {
    if (!panes.length) {
        return;
    }
    const liveKeys = live.length
        ? live.reduce((keys, pane) => keys.add(paneKey(pane)), new Set<string>())
        : undefined;
    /** A loop skips `awaitedForEach`'s callback and wrapper promise per pane. */
    for (const pane of panes) {
        if (liveKeys?.has(paneKey(pane))) {
            continue;
        }
        try {
            if (!(await hasFolderSession(pane))) {
                continue;
            }
            await spawnPane(pane);
            /**
             * Each spawn returns before its shell finishes starting, so spawning a few hundred
             * panes back to back pegs every core until they all settle.
             */
            await wait({
                milliseconds: 500,
            });
        } catch (error) {
            log.warning(
                `Failed to restore ${pane.kind} tab in ${pane.folder}: ${extractErrorMessage(error)}`,
            );
        }
    }
}

/**
 * Restarts every pane that was running when this server last ran, such as before a reboot. Then
 * keeps recording which panes are running so the next start can do the same.
 */
export async function startLivePaneTracking() {
    const state: {
        tracked: ReturnType<typeof trackLivePanes> | undefined;
        written: ReturnType<typeof trackLivePanes> | undefined;
    } = {
        tracked: undefined,
        written: undefined,
    };
    async function runPass(live: ReadonlyArray<Readonly<LivePane>>) {
        if (!state.tracked) {
            const recorded = await readRecordedPanes();
            await restorePanes({
                panes: recorded,
                live,
            });
            state.tracked = recorded.map((pane) => {
                return {
                    ...pane,
                    goneSinceMs: undefined,
                };
            });
            return;
        }
        const tracked = trackLivePanes({
            tracked: state.tracked,
            live,
            nowMs: Date.now(),
        });
        state.tracked = tracked;
        if (
            state.written === tracked ||
            (state.written &&
                haveSamePaneOrder({
                    first: state.written,
                    second: tracked,
                }))
        ) {
            state.written = tracked;
            return;
        }
        const panes = toRecordedPanes(tracked);
        await writeFileAtomically({
            path: livePanesPath,
            contents: JSON.stringify(
                {
                    panes,
                } satisfies typeof recordedPanesShape.runtimeType,
                undefined,
                4,
            ),
        });
        state.written = tracked;
    }
    function scheduleNextPass() {
        setTimeout(
            () => {
                /**
                 * An unreachable daemon says nothing about which panes are running, so the pass is
                 * skipped.
                 */
                getAllLivePaneSessions()
                    .then(runPass, () => undefined)
                    .catch((error: unknown) => {
                        log.warning(`Failed to record live tabs: ${extractErrorMessage(error)}`);
                    })
                    .finally(scheduleNextPass);
            },
            convertDuration(
                {
                    seconds: 5,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds,
        );
    }
    try {
        await runPass(await getAllLivePaneSessions());
    } finally {
        scheduleNextPass();
    }
}
