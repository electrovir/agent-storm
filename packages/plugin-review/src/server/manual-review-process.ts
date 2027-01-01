/**
 * The child process side of `runInManualReviewProcess`: runs the `ManualReview` method it's sent,
 * sending back each review state change and then the method's outcome.
 */

import {extractErrorMessage} from '@augment-vir/common';
import {ManualReview} from 'manual-review';
import {
    ManualReviewProcessMethod,
    type ManualReviewProcessCall,
    type ManualReviewProcessData,
    type ManualReviewProcessMessage,
} from './manual-review-process-call.js';
import {runWithRulesConfigFallback} from './rules-config-fallback.js';

const calls: {
    [Method in ManualReviewProcessMethod]: (
        review: Readonly<ManualReview>,
        call: Readonly<Extract<ManualReviewProcessCall, {method: Method}>>,
    ) => Promise<string | undefined>;
} = {
    async [ManualReviewProcessMethod.Start](review, {pr}) {
        return (
            await review.start({
                pr,
            })
        ).copyPath;
    },
    async [ManualReviewProcessMethod.Reset](review) {
        await review.reset();
        return undefined;
    },
    async [ManualReviewProcessMethod.Abort](review) {
        await review.abort();
        return undefined;
    },
    async [ManualReviewProcessMethod.Submit](review, {options}) {
        await review.submit(options);
        return undefined;
    },
};

/** Exits once the outcome is out, even if the PR's rules config left something running. */
function sendOutcomeAndExit(message: Readonly<ManualReviewProcessMessage>) {
    process.send?.(message, undefined, undefined, () => {
        process.exit();
    });
}

/**
 * The server settles a review it was running when it quit, so carrying on without it could post a
 * review twice or race the review's next action.
 */
process.once('disconnect', () => {
    process.exit();
});

process.once(
    'message',
    async ({repoDir, reviewCopiesDir, reviewFolder, call}: Readonly<ManualReviewProcessData>) => {
        try {
            sendOutcomeAndExit({
                copyPath: await runWithRulesConfigFallback({
                    reviewFolder,
                    async run(rulesConfig) {
                        return await (
                            calls[call.method] satisfies (
                                review: Readonly<ManualReview>,
                                call: any,
                            ) => Promise<string | undefined> as (
                                review: Readonly<ManualReview>,
                                call: Readonly<ManualReviewProcessCall>,
                            ) => Promise<string | undefined>
                        )(
                            new ManualReview({
                                repoDir,
                                reviewCopiesDir,
                                rulesConfig,
                                onReviewStateChange(state) {
                                    process.send?.({
                                        state,
                                    } satisfies ManualReviewProcessMessage);
                                },
                            }),
                            call,
                        );
                    },
                }),
            });
        } catch (error) {
            sendOutcomeAndExit({
                errorMessage: extractErrorMessage(error),
            });
        }
    },
);
