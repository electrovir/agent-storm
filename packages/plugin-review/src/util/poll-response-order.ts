/**
 * Orders the responses of overlapping poll requests so an older response never replaces a newer
 * one. Call `startRequest` before each request and `acceptResponse` with its number when it
 * resolves.
 */
export function createPollResponseOrder() {
    const requests = {
        started: 0,
        lastHandled: 0,
    };
    return {
        startRequest() {
            return ++requests.started;
        },
        acceptResponse(requestNumber: number) {
            if (requestNumber <= requests.lastHandled) {
                return false;
            }
            requests.lastHandled = requestNumber;
            return true;
        },
        /** Makes `acceptResponse` reject every request started so far, such as after a reset. */
        discardPendingResponses() {
            requests.lastHandled = requests.started;
        },
    };
}
