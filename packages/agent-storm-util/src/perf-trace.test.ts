import {assert} from '@augment-vir/assert';
import {awaitedForEach, createArray, wait} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {
    startPerfTrace,
    takePerfTrace,
    tracePerfPromise,
    tracePerfSpan,
    traceSyncPerfSpan,
} from './perf-trace.js';

describe(tracePerfSpan.name, () => {
    it('records spans into the trace its async context runs in', async () => {
        const traces = await Promise.all(
            [
                'first',
                'second',
            ].map(async (name) => {
                return await startPerfTrace(async () => {
                    await tracePerfSpan(name, () => {
                        return wait({
                            milliseconds: 5,
                        });
                    });
                    await tracePerfSpan(`${name} failure`, () => {
                        throw new Error('fails');
                    }).catch(() => undefined);
                    return takePerfTrace();
                });
            }),
        );
        assert.deepEquals(
            traces.map((trace) => {
                return trace?.spans.map((span) => {
                    return [
                        span.name,
                        span.isFailed,
                    ];
                });
            }),
            [
                [
                    [
                        'first',
                        false,
                    ],
                    [
                        'first failure',
                        true,
                    ],
                ],
                [
                    [
                        'second',
                        false,
                    ],
                    [
                        'second failure',
                        true,
                    ],
                ],
            ],
        );
    });

    it('returns the existing promise when no trace is active', () => {
        const pending = Promise.resolve('result');
        const result = tracePerfSpan('pending', () => pending);

        assert.tsType(result).equals<Promise<string>>();
        assert.strictEquals(result, pending);
    });

    it('returns a rejected promise when an untraced callback throws', async () => {
        await assert.throws(
            tracePerfSpan('failure', () => {
                throw new Error('Callback failed.');
            }),
            {
                matchMessage: 'Callback failed.',
            },
        );
    });

    it('only builds a dynamic span name for an active trace', async () => {
        const calls: string[] = [];
        function nameSpan() {
            calls.push('name');
            return 'dynamic span';
        }
        function runSpan() {
            calls.push('callback');
        }

        await tracePerfSpan(nameSpan, runSpan);
        const trace = await startPerfTrace(async () => {
            await tracePerfSpan(nameSpan, runSpan);
            const taken = takePerfTrace();
            await tracePerfSpan(nameSpan, runSpan);
            return taken;
        });

        assert.deepEquals(calls, [
            'callback',
            'name',
            'callback',
            'callback',
        ]);
        assert.deepEquals(
            trace?.spans.map(({name}) => name),
            ['dynamic span'],
        );
    });

    it('stops recording once the trace is taken', async () => {
        const trace = await startPerfTrace(async () => {
            const taken = takePerfTrace();
            await tracePerfSpan('late', () => undefined);
            return taken;
        });
        assert.isLengthExactly(trace?.spans || [], 0);
        assert.isUndefined(
            startPerfTrace(() => {
                takePerfTrace();
                return takePerfTrace();
            }),
        );
    });

    it('counts spans past the cap and skips their names', async () => {
        const spanCount = 5000;
        const namedSpans: string[] = [];
        const trace = await startPerfTrace(async () => {
            await awaitedForEach(
                createArray(spanCount, (index) => index),
                async (index) => {
                    await tracePerfSpan(
                        () => {
                            const name = `span ${index}`;
                            namedSpans.push(name);
                            return name;
                        },
                        () => undefined,
                    );
                },
            );
            return takePerfTrace();
        });
        assert.isDefined(trace);
        assert.isAbove(trace.droppedSpanCount, 0);
        assert.strictEquals(trace.spans.length + trace.droppedSpanCount, spanCount);
        assert.deepEquals(
            namedSpans,
            trace.spans.map(({name}) => name),
        );
    });
});

describe(tracePerfPromise.name, () => {
    it('records settlement only while a trace is active', async () => {
        const pending = Promise.resolve('result');
        assert.strictEquals(tracePerfPromise('outside', pending), pending);

        const trace = await startPerfTrace(async () => {
            assert.strictEquals(await tracePerfPromise('success', pending), 'result');
            await assert.throws(
                tracePerfPromise('failure', Promise.reject(new Error('Promise rejected.'))),
                {
                    matchMessage: 'Promise rejected.',
                },
            );
            const taken = takePerfTrace();
            assert.strictEquals(tracePerfPromise('late', pending), pending);
            return taken;
        });

        assert.deepEquals(
            trace?.spans.map(({name, isFailed}) => {
                return {
                    name,
                    isFailed,
                };
            }),
            [
                {
                    name: 'success',
                    isFailed: false,
                },
                {
                    name: 'failure',
                    isFailed: true,
                },
            ],
        );
    });
});

describe(traceSyncPerfSpan.name, () => {
    it('forwards arguments, returns results, and records failures synchronously', () => {
        const response = {
            label: 'result',
        };
        function readResponse(label: string, input: Readonly<typeof response>) {
            assert.strictEquals(label, input.label);
            return input;
        }
        const trace = startPerfTrace(() => {
            assert.strictEquals(
                traceSyncPerfSpan('success', readResponse, 'result', response),
                response,
            );
            assert.throws(
                () => {
                    return traceSyncPerfSpan('failure', () => {
                        throw new Error('Callback failed.');
                    });
                },
                {
                    matchMessage: 'Callback failed.',
                },
            );
            return takePerfTrace();
        });
        assert.deepEquals(
            trace?.spans.map(({name, isFailed}) => {
                return [
                    name,
                    isFailed,
                ];
            }),
            [
                [
                    'success',
                    false,
                ],
                [
                    'failure',
                    true,
                ],
            ],
        );
    });
});
