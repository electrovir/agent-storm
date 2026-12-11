import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {peekPerfWindow, PerfCategory, recordPerf, takePerfWindow} from './perf-stats.js';

describe(recordPerf.name, () => {
    it('keeps earlier readings stable while recording more samples', () => {
        takePerfWindow();
        const render = {
            category: PerfCategory.Render,
            name: 'vir-test',
        };
        recordPerf(render, 2);
        recordPerf(render, 3);
        const read = peekPerfWindow();
        const earlier = read(PerfCategory.Render);
        assert.strictEquals(read(PerfCategory.Render), earlier);

        recordPerf(render, 1);
        recordPerf(render, 5);
        const finished = takePerfWindow();
        recordPerf(render, 7);
        assert.strictEquals(finished(PerfCategory.Render), read(PerfCategory.Render));
        assert.deepEquals(
            [
                earlier[0],
                finished(PerfCategory.Render)[0],
                peekPerfWindow()(PerfCategory.Render)[0],
            ],
            [
                {
                    name: render.name,
                    count: 2,
                    totalMilliseconds: 5,
                    maxMilliseconds: 3,
                },
                {
                    name: render.name,
                    count: 4,
                    totalMilliseconds: 11,
                    maxMilliseconds: 5,
                },
                {
                    name: render.name,
                    count: 1,
                    totalMilliseconds: 7,
                    maxMilliseconds: 7,
                },
            ],
        );
        takePerfWindow();
    });

    it('keeps snapshots for untouched categories', () => {
        takePerfWindow();
        const read = peekPerfWindow();
        const renders = read(PerfCategory.Render);
        const requests = read(PerfCategory.Request);
        recordPerf(
            {
                category: PerfCategory.Request,
                name: 'GET /fixture',
            },
            12,
        );

        assert.strictEquals(read(PerfCategory.Render), renders);
        assert.isLengthExactly(requests, 0);
        assert.isLengthExactly(read(PerfCategory.Request), 1);
        takePerfWindow();
    });
});
