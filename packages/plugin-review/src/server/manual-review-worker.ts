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

const port = assertWrap.isDefined(parentPort);
const {repoDir, reviewCopiesDir, call} = workerData as ManualReviewWorkerData;

const review = new ManualReview({
    repoDir,
    reviewCopiesDir,
    onReviewStateChange(state) {
        port.postMessage({
            state,
        } satisfies ManualReviewWorkerMessage);
    },
});

const calls: {
    [Method in ManualReviewWorkerMethod]: (
        call: Readonly<Extract<ManualReviewWorkerCall, {method: Method}>>,
    ) => Promise<string | undefined>;
} = {
    async [ManualReviewWorkerMethod.Start]({pr}) {
        return (
            await review.start({
                pr,
            })
        ).copyPath;
    },
    async [ManualReviewWorkerMethod.Reset]() {
        await review.reset();
        return undefined;
    },
    async [ManualReviewWorkerMethod.Abort]() {
        await review.abort();
        return undefined;
    },
    async [ManualReviewWorkerMethod.Submit]({options}) {
        await review.submit(options);
        return undefined;
    },
};

try {
    port.postMessage({
        copyPath: await (
            calls[call.method] satisfies (call: any) => Promise<string | undefined> as (
                call: Readonly<ManualReviewWorkerCall>,
            ) => Promise<string | undefined>
        )(call),
    } satisfies ManualReviewWorkerMessage);
} catch (error) {
    port.postMessage({
        errorMessage: extractErrorMessage(error),
    } satisfies ManualReviewWorkerMessage);
}
