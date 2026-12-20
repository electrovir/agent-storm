import {check} from '@augment-vir/assert';
import {type MaybePromise} from '@augment-vir/common';
import {AsyncLocalStorage} from 'node:async_hooks';
import {performance} from 'node:perf_hooks';

/** Spans past this many in one trace are dropped, so a runaway loop can't grow a trace forever. */
const maxSpanCount = 2000;

/**
 * One timed step inside a {@link PerfTrace}, such as a `git` command or a SQLite query.
 *
 * @category Internal
 */
export type PerfSpan = {
    name: string;
    /** Since its trace started. */
    startMilliseconds: number;
    milliseconds: number;
    isFailed: boolean;
};

/**
 * The spans recorded while one piece of work ran, from {@link startPerfTrace}.
 *
 * @category Internal
 */
export type PerfTrace = {
    /** From `performance.now()`. */
    startedAt: number;
    spans: PerfSpan[];
    /** Spans not kept once {@link PerfTrace.spans} was full. */
    droppedSpanCount: number;
    /**
     * Set by {@link takePerfTrace}. Work the traced code started without awaiting, like a session
     * loop, keeps the trace as its async context, and its spans would otherwise pile up forever.
     */
    isEnded: boolean;
};

/** On `globalThis` because each plugin's server bundle carries its own copy of this module. */
function getPerfTraceStorage() {
    const key = Symbol.for('agent-storm.perf-trace-storage');
    const existing: unknown = Reflect.get(globalThis, key);
    if (existing instanceof AsyncLocalStorage) {
        return existing satisfies AsyncLocalStorage<unknown> as AsyncLocalStorage<PerfTrace>;
    }
    const created = new AsyncLocalStorage<PerfTrace>();
    Reflect.set(globalThis, key, created);
    return created;
}

const perfTraceStorage = getPerfTraceStorage();
const droppedSpanRecorders = new WeakMap<PerfTrace, () => void>();

/**
 * Runs `callback` in a new trace: every {@link tracePerfSpan} its async work reaches, in this
 * process and in plugin bundles, records into that trace until {@link takePerfTrace} ends it.
 *
 * @category Util
 */
export function startPerfTrace<Result>(callback: (trace: PerfTrace) => Result) {
    const trace: PerfTrace = {
        startedAt: performance.now(),
        spans: [],
        droppedSpanCount: 0,
        isEnded: false,
    };
    return perfTraceStorage.run(trace, () => callback(trace));
}

/**
 * Ends `trace` (by default the one the current async context runs in) and returns it, or
 * `undefined` outside a trace or once it was already taken.
 *
 * @category Util
 */
export function takePerfTrace(trace = perfTraceStorage.getStore()) {
    if (!trace || trace.isEnded) {
        return undefined;
    }
    trace.isEnded = true;
    return trace;
}

/**
 * Runs `callback` and records how long it takes in the current trace (see {@link startPerfTrace}). A
 * function passed as `name` runs before the callback while the trace has room for another span.
 * Outside a trace, a native promise from `callback` is returned directly.
 *
 * @category Util
 */
export function tracePerfSpan<Result>(
    name: string | (() => string),
    callback: () => MaybePromise<Result>,
) {
    try {
        const recordSpan = beginPerfSpan(name);
        return recordSpan ? runTracedSpan(recordSpan, callback) : Promise.resolve(callback());
    } catch (error) {
        return new Promise<never>(() => {
            throw error;
        });
    }
}

/**
 * Records how long an already-started promise takes to settle from this call onward.
 *
 * @category Util
 */
export function tracePerfPromise<Result>(name: string, promise: Promise<Result>) {
    const recordSpan = beginPerfSpan(name);
    const pending = Promise.resolve(promise);
    if (!recordSpan) {
        return pending;
    }
    return pending.then(
        (result) => {
            recordSpan(false);
            return result;
        },
        (error: unknown) => {
            recordSpan(true);
            throw error;
        },
    );
}

/**
 * Synchronous counterpart of {@link tracePerfSpan}. Forwards `args` to the callback and propagates
 * callback errors immediately.
 *
 * @category Util
 */
export function traceSyncPerfSpan<Result, Args extends ReadonlyArray<unknown> = []>(
    name: string,
    callback: (...args: Args) => Result,
    ...args: Args
) {
    const recordSpan = beginPerfSpan(name);
    try {
        const result = callback(...args);
        recordSpan?.(false);
        return result;
    } catch (error) {
        recordSpan?.(true);
        throw error;
    }
}

function beginPerfSpan(name: string | (() => string)) {
    const trace = perfTraceStorage.getStore();
    if (!trace || trace.isEnded) {
        return undefined;
    } else if (trace.spans.length >= maxSpanCount) {
        const cached = droppedSpanRecorders.get(trace);
        if (cached) {
            return cached;
        }
        const recordDroppedSpan = function recordDroppedSpan() {
            if (!trace.isEnded) {
                trace.droppedSpanCount++;
            }
        };
        droppedSpanRecorders.set(trace, recordDroppedSpan);
        return recordDroppedSpan;
    } else {
        const spanName = check.isFunction(name) ? name() : name;
        const startedAt = performance.now();
        return (isFailed: boolean) => {
            if (trace.isEnded) {
                return;
            } else if (trace.spans.length >= maxSpanCount) {
                trace.droppedSpanCount++;
                return;
            }
            /** Mutated in place: a trace can collect thousands of spans, one per query. */
            trace.spans.push({
                name: spanName,
                startMilliseconds: startedAt - trace.startedAt,
                milliseconds: performance.now() - startedAt,
                isFailed,
            });
        };
    }
}

async function runTracedSpan<Result>(
    recordSpan: (isFailed: boolean) => void,
    callback: () => MaybePromise<Result>,
) {
    try {
        const result = callback();
        const resolvedResult = result == undefined ? result : await result;
        recordSpan(false);
        return resolvedResult;
    } catch (error) {
        recordSpan(true);
        throw error;
    }
}
