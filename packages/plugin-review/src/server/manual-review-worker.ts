/**
 * The worker side of `runInManualReviewWorker`: runs one `ManualReview` method, posting each review
 * state change and then the method's outcome.
 */

import {assertWrap} from '@augment-vir/assert';
import {extractErrorMessage} from '@augment-vir/common';
import {ManualReview} from 'manual-review';
import {parentPort, workerData} from 'node:worker_threads';
import {
    ManualReviewWorkerMethod,
    type ManualReviewWorkerCall,
    type ManualReviewWorkerData,
    type ManualReviewWorkerMessage,
} from './manual-review-worker-call.js';
import {runWithRulesConfigFallback} from './rules-config-fallback.js';

const port = assertWrap.isDefined(parentPort);
const {repoDir, reviewCopiesDir, reviewFolder, call} = workerData as ManualReviewWorkerData;

const calls: {
    [Method in ManualReviewWorkerMethod]: (
        review: Readonly<ManualReview>,
        call: Readonly<Extract<ManualReviewWorkerCall, {method: Method}>>,
    ) => Promise<string | undefined>;
} = {
    async [ManualReviewWorkerMethod.Start](review, {pr}) {
        return (
            await review.start({
                pr,
            })
        ).copyPath;
    },
    async [ManualReviewWorkerMethod.Reset](review) {
        await review.reset();
        return undefined;
    },
    async [ManualReviewWorkerMethod.Abort](review) {
        await review.abort();
        return undefined;
    },
    async [ManualReviewWorkerMethod.Submit](review, {options}) {
        await review.submit(options);
        return undefined;
    },
};

try {
    port.postMessage({
        copyPath: await runWithRulesConfigFallback({
            reviewFolder,
            async run(rulesConfig) {
                return await (
                    calls[call.method] satisfies (
                        review: Readonly<ManualReview>,
                        call: any,
                    ) => Promise<string | undefined> as (
                        review: Readonly<ManualReview>,
                        call: Readonly<ManualReviewWorkerCall>,
                    ) => Promise<string | undefined>
                )(
                    new ManualReview({
                        repoDir,
                        reviewCopiesDir,
                        rulesConfig,
                        onReviewStateChange(state) {
                            port.postMessage({
                                state,
                            } satisfies ManualReviewWorkerMessage);
                        },
                    }),
                    call,
                );
            },
        }),
    } satisfies ManualReviewWorkerMessage);
} catch (error) {
    port.postMessage({
        errorMessage: extractErrorMessage(error),
    } satisfies ManualReviewWorkerMessage);
}
