import {type ClientFreezeRequest, type PerfTiming} from '@agent-storm/common';
import {
    mapEnumToObject,
    type Overwrite,
    type PartialWithUndefined,
    type SelectFrom,
} from '@augment-vir/common';

/** What the page sends this worker every second while its main thread is running. */
export type FreezeWatchdogPing =
    | Readonly<{isVisible: false}>
    | Readonly<{
          isVisible: true;
          backendUrl: string;
          csrfHeaderName: string;
          /** The worker can't read cookies, so the page passes the login's CSRF token along. */
          csrfToken: string | undefined;
          /** The worker keeps the latest timing lists while a window is visible. */
          activity: Readonly<
              Overwrite<
                  Omit<ClientFreezeRequest, 'frozenSeconds' | 'isOngoing'>,
                  PartialWithUndefined<
                      SelectFrom<
                          ClientFreezeRequest,
                          {
                              renders: true;
                              requests: true;
                          }
                      >
                  >
              >
          >;
      }>;

export enum PerfCategory {
    Render = 'render',
    Request = 'request',
    Stall = 'stall',
}

type PerfTimingEntry = {
    timing: PerfTiming;
    hasBeenRead: boolean;
};

type PerfCategorySnapshot = Readonly<{
    timings: ReadonlyArray<Readonly<PerfTiming>>;
    count: number;
}>;

const emptySnapshot: PerfCategorySnapshot = Object.freeze({
    timings: Object.freeze([]),
    count: 0,
});

function createPerfWindow() {
    const categories = mapEnumToObject(
        PerfCategory,
        (): {
            entries: Map<string, PerfTimingEntry> | undefined;
            snapshot: PerfCategorySnapshot | undefined;
        } => {
            return {
                entries: undefined,
                snapshot: undefined,
            };
        },
    );
    return {
        categories,
        readCategory(this: void, category: PerfCategory) {
            const state = categories[category];
            if (!state.entries) {
                return emptySnapshot;
            }
            if (!state.snapshot) {
                let count = 0;
                const timings = Array.from(state.entries.values(), (entry) => {
                    entry.hasBeenRead = true;
                    count += entry.timing.count;
                    return entry.timing;
                });
                state.snapshot = {
                    timings,
                    count,
                };
            }
            return state.snapshot;
        },
    };
}

/**
 * Mutated in place: renders are recorded on every element update, so a render loop would otherwise
 * copy these maps thousands of times a second, which is the very slowdown being measured.
 */
let currentWindow = createPerfWindow();

/** Adds one timed run of `name` to the current window. */
export function recordPerf(
    {
        category,
        name,
    }: Readonly<{
        category: PerfCategory;
        name: string;
    }>,
    milliseconds: number,
) {
    const state = currentWindow.categories[category];
    const entries = (state.entries ||= new Map<string, PerfTimingEntry>());
    const entry = entries.get(name);
    const previous = entry?.timing;
    const count = (previous?.count || 0) + 1;
    const totalMilliseconds = (previous?.totalMilliseconds || 0) + milliseconds;
    const maxMilliseconds = Math.max(previous?.maxMilliseconds || 0, milliseconds);
    if (entry && !entry.hasBeenRead) {
        entry.timing.count = count;
        entry.timing.totalMilliseconds = totalMilliseconds;
        entry.timing.maxMilliseconds = maxMilliseconds;
        return;
    }
    state.snapshot = undefined;
    const timing = {
        name,
        count,
        totalMilliseconds,
        maxMilliseconds,
    };
    if (entry) {
        entry.timing = timing;
        entry.hasBeenRead = false;
    } else {
        entries.set(name, {
            timing,
            hasBeenRead: false,
        });
    }
}

/**
 * Returns a reader for the current window. A category shares its snapshot until its next sample,
 * and earlier snapshots keep their values.
 */
export function peekPerfWindow() {
    return currentWindow.readCategory;
}

/** Same as {@link peekPerfWindow}, but also starts a new window. */
export function takePerfWindow() {
    const taken = currentWindow;
    currentWindow = createPerfWindow();
    return taken.readCategory;
}
