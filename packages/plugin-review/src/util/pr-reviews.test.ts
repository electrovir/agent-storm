import {ManualReviewVerdict, PrStatus} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {awaitedForEach, pickObjectKeys} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {createPrReviews} from './pr-reviews.js';
import {reviewClient} from './review-client.js';

describe(createPrReviews.name, () => {
    it('shows the status of a verdict, and rolls it back when the post fails', async () => {
        const originalCall = pickObjectKeys(reviewClient, [
            'call',
        ]);
        const pullRequest = {
            url: 'https://github.com/example/project/pull/1',
        };
        try {
            await awaitedForEach(
                [
                    true,
                    false,
                ],
                async (isSent) => {
                    const statusRequests: (PrStatus | undefined)[] = [];
                    Object.assign(reviewClient, {
                        call(
                            name: 'holdPrStatus',
                            request: Readonly<{status?: PrStatus | undefined}>,
                        ) {
                            statusRequests.push(request.status);
                            return Promise.resolve();
                        },
                    });

                    const reviews = createPrReviews();
                    const result = await reviews.requestVerdict({
                        pullRequest,
                        verdict: ManualReviewVerdict.Approve,
                        refreshFolders() {
                            return Promise.resolve();
                        },
                        sendVerdict() {
                            return Promise.resolve(isSent);
                        },
                    });
                    assert.deepEquals(
                        {
                            result,
                            statusRequests,
                            status: reviews.value.verdicts[pullRequest.url]?.prStatus,
                        },
                        {
                            result: isSent,
                            statusRequests: isSent
                                ? [
                                      PrStatus.Approved,
                                  ]
                                : [
                                      PrStatus.Approved,
                                      undefined,
                                  ],
                            status: isSent ? PrStatus.Approved : undefined,
                        },
                    );
                },
            );
        } finally {
            Object.assign(reviewClient, originalCall);
        }
    });
});
