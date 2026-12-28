import {type AppContext} from '@agent-storm/core/frontend';
import {assertWrap} from '@augment-vir/assert';
import {type SelectFrom} from '@augment-vir/common';
import {Observable} from 'element-vir';
import {reviewActivityId} from '../review-api.js';
import {createPrQueues, type PrQueueKind} from './pr-queues.js';
import {createPrReviews} from './pr-reviews.js';
import {reviewMemory} from './review-memory.js';

/** Everything the Review plugin keeps for the app's whole life. */
export function createReviewState() {
    const hiddenPullRequests = new Observable<ReadonlyArray<string>>({
        defaultValue: reviewMemory.hiddenPullRequests.read(),
    });
    reviewMemory.hiddenPullRequests.subscribe((hidden) => {
        hiddenPullRequests.setValue(hidden);
    });
    return {
        /** The Review tab's count reads this, since the app only re-renders on an `Observable`. */
        hiddenPullRequests,
        prQueues: createPrQueues(),
        /** PR details and sent verdicts, shared by every tab that reviews a PR. */
        prReviews: createPrReviews(),
        /**
         * The Review tab's list. Undefined until picked this session, so the stored pick can load
         * later.
         */
        queue: new Observable<PrQueueKind | undefined>({
            defaultValue: undefined,
        }),
        /**
         * Set to a new object each time the user selects a PR, which clears that PR's review folder
         * error so the folder is asked for again. Notifies on every set, since each new object is a
         * new retry.
         */
        retry: new Observable<Readonly<{key: string}> | undefined>({
            equalityCheck: undefined,
            defaultValue: undefined,
        }),
    };
}

export type ReviewState = ReturnType<typeof createReviewState>;

/** The Review activity's state, which the activity creates for the window's whole life. */
export function findReviewState({
    activityStates,
}: Readonly<SelectFrom<AppContext, {activityStates: true}>>) {
    return assertWrap.isDefined(activityStates[reviewActivityId]) satisfies unknown as ReviewState;
}
