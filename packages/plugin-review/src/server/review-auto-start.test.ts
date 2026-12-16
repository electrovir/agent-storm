import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {convertDuration} from 'date-vir';
import {canLaunchReview, canRetryFailedPost} from './review-auto-start.js';

const longAgo =
    Date.now() -
    convertDuration(
        {
            days: 1,
        },
        {
            milliseconds: true,
        },
    ).milliseconds;

describe(canLaunchReview.name, () => {
    it('launches a PR with no launch, and waits out a launch in progress', () => {
        assert.deepEquals(
            [
                canLaunchReview(undefined),
                canLaunchReview({
                    startedAt: longAgo,
                    isLaunching: true,
                }),
            ],
            [
                true,
                false,
            ],
        );
    });

    it('relaunches past the retry gap, or sooner for a verdict newer than the launch', () => {
        const recentLaunch = {
            startedAt: Date.now() - 1000,
            isLaunching: false,
        };
        assert.deepEquals(
            [
                canLaunchReview({
                    startedAt: longAgo,
                    isLaunching: false,
                }),
                canLaunchReview(recentLaunch),
                canLaunchReview(recentLaunch, Date.now()),
                canLaunchReview(recentLaunch, recentLaunch.startedAt - 1),
            ],
            [
                true,
                false,
                true,
                false,
            ],
        );
    });
});

describe(canRetryFailedPost.name, () => {
    it('retries a first failure, and a failure past the retry gap', () => {
        assert.deepEquals(
            [
                canRetryFailedPost(undefined),
                canRetryFailedPost({
                    count: 1,
                    sentAt: longAgo,
                }),
            ],
            [
                true,
                true,
            ],
        );
    });

    it('stops inside the retry gap and after the retry cap', () => {
        assert.deepEquals(
            [
                canRetryFailedPost({
                    count: 1,
                    sentAt: Date.now(),
                }),
                canRetryFailedPost({
                    count: 3,
                    sentAt: longAgo,
                }),
            ],
            [
                false,
                false,
            ],
        );
    });
});
