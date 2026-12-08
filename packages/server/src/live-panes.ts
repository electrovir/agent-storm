import {PaneKind} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {
    awaitedForEach,
    extractErrorMessage,
    getObjectTypedKeys,
    log,
    wait,
    wrapInTry,
    type Overwrite,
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
const recordedPaneKeys = getObjectTypedKeys(recordedPaneShape.default);

export type LivePane = Overwrite<
    typeof recordedPaneShape.runtimeType,
    {
        kind: PaneKind;
    }
>;

type PaneId = Pick<LivePane, 'folder' | 'kind' | 'sessionId'>;

export type TrackedPane = PaneId & {
    /** When the pane was first seen gone. Undefined while it is running. */
    goneSinceMs: number | undefined;
};

/**
 * How long a pane is still remembered as running after it stops. A shutdown or reboot kills the
 * panes moments before it kills this server, and forgetting them in that gap would leave nothing to
 * restore.
 */
const stoppedGracePeriod: AnyDuration = {
    seconds: 30,
};

function isWithinGracePeriod({sinceMs, nowMs}: Readonly<{sinceMs: number; nowMs: number}>) {
    return (
        nowMs - sinceMs <
        convertDuration(stoppedGracePeriod, {
            milliseconds: true,
        }).milliseconds
    );
}

function haveSamePaneOrder({
    first,
    second,
}: Readonly<{
    first: ReadonlyArray<Readonly<PaneId>>;
    second: ReadonlyArray<Readonly<PaneId>>;
}>) {
    return (
        first.length === second.length &&
        first.every((pane, index) => {
            const secondPane = second[index];
            return (
                check.isDefined(secondPane) &&
                recordedPaneKeys.every((key) => pane[key] === secondPane[key])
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

function withPaneKey<Pane extends Readonly<PaneId>>(pane: Pane) {
    return {
        pane,
        key: paneKey(pane),
    };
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
        }) &&
        tracked.every(({goneSinceMs}) => goneSinceMs == undefined)
    ) {
        return tracked;
    }
    const livePanes = live.map(withPaneKey);
    const trackedPanes = tracked.map(withPaneKey);
    const liveKeys = new Set(livePanes.map(({key}) => key));
    const trackedKeys = new Set(trackedPanes.map(({key}) => key));
    const kept = trackedPanes.flatMap(({pane, key}): TrackedPane[] => {
        const goneSinceMs = liveKeys.has(key) ? undefined : (pane.goneSinceMs ?? nowMs);
        if (
            goneSinceMs != undefined &&
            !isWithinGracePeriod({
                sinceMs: goneSinceMs,
                nowMs,
            })
        ) {
            return [];
        }
        return [
            {
                ...pane,
                goneSinceMs,
            },
        ];
    });
    const added = livePanes
        .filter(({key}) => !trackedKeys.has(key))
        .map(({pane}): TrackedPane => {
            return {
                folder: pane.folder,
                kind: pane.kind,
                sessionId: pane.sessionId,
                goneSinceMs: undefined,
            };
        });
    return [
        ...kept,
        ...added,
    ];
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
    return panes.flatMap((pane): LivePane[] => {
        return check.isEnumValue(pane.kind, PaneKind)
            ? [
                  {
                      folder: pane.folder,
                      kind: pane.kind,
                      sessionId: pane.sessionId,
                  },
              ]
            : [];
    });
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
    const liveKeys = new Set(live.map(paneKey));
    const toRestore = panes.filter((pane) => !liveKeys.has(paneKey(pane)));
    await awaitedForEach(toRestore, async (pane) => {
        try {
            const target = {
                folder: pane.folder,
                kind: pane.kind,
                sessionId: pane.sessionId,
            };
            if (!(await hasFolderSession(target))) {
                return;
            }
            await spawnPane(target);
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
    });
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
