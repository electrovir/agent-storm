import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {
    aiChatPaneId,
    allowedThreadOrigins,
    buildPluginId,
    reviewActivityId,
    ThreadOrigin,
} from './build-threads.js';

describe(allowedThreadOrigins.name, () => {
    it('allows every origin when no lists are restricted', () => {
        assert.deepEquals(
            allowedThreadOrigins({
                folders: [],
            }).toSorted(),
            Object.values(ThreadOrigin).toSorted(),
        );
    });

    it('allows only the origins whose activity or pane is listed', () => {
        assert.deepEquals(
            allowedThreadOrigins({
                folders: [],
                activities: [
                    buildPluginId,
                ],
                panes: [
                    aiChatPaneId,
                ],
            }).toSorted(),
            [
                ThreadOrigin.User,
                ThreadOrigin.SelfImprove,
                ThreadOrigin.SideChat,
                ThreadOrigin.PaneChat,
            ].toSorted(),
        );
    });

    it('treats the review activity as covering review and watch threads', () => {
        assert.deepEquals(
            allowedThreadOrigins({
                folders: [],
                activities: [
                    reviewActivityId,
                ],
                panes: [],
            }).toSorted(),
            [
                ThreadOrigin.Review,
                ThreadOrigin.Watch,
            ].toSorted(),
        );
    });
});
