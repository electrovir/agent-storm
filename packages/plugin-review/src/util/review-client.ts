import {type PluginCallResponse} from '@agent-storm/common';
import {createPluginApiClient} from '@agent-storm/core/frontend';
import {reviewApi} from '../review-api.js';

/** Calls the Review plugin's server part. */
export const reviewClient = createPluginApiClient(reviewApi);

const queuedReviewThreadReads = new Map<
    string,
    Promise<PluginCallResponse<typeof reviewApi, 'readReviewThreads'>>
>();

export function queueReviewThreadRead(folder: string) {
    const queued = queuedReviewThreadReads.get(folder);
    if (queued) {
        return queued;
    }
    const scheduled = Promise.resolve().then(() => {
        queuedReviewThreadReads.delete(folder);
        return reviewClient.call('readReviewThreads', {
            folder,
        });
    });
    queuedReviewThreadReads.set(folder, scheduled);
    return scheduled;
}
