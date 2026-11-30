import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createPollResponseOrder} from './poll-response-order.js';

describe(createPollResponseOrder.name, () => {
    it('rejects an older response that arrives after a newer one', () => {
        const order = createPollResponseOrder();
        const first = order.startRequest();
        const second = order.startRequest();

        assert.isTrue(order.acceptResponse(second));
        assert.isFalse(order.acceptResponse(first));
    });

    it('rejects a repeated response', () => {
        const order = createPollResponseOrder();
        const request = order.startRequest();

        assert.isTrue(order.acceptResponse(request));
        assert.isFalse(order.acceptResponse(request));
    });

    it('rejects every response started before discardPendingResponses', () => {
        const order = createPollResponseOrder();
        const pending = order.startRequest();
        order.discardPendingResponses();
        const later = order.startRequest();

        assert.isFalse(order.acceptResponse(pending));
        assert.isTrue(order.acceptResponse(later));
    });
});
