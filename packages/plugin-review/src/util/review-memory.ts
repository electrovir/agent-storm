import {
    defineNumberSetting,
    defineRememberedSelection,
    defineSetting,
    sidebarWidth,
} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {PrQueueKind} from './pr-queues.js';

/** The order the Review pane lists a PR's previous conversations in. */
export enum ConversationSortOrder {
    NewestFirst = 'newest-first',
    OldestFirst = 'oldest-first',
}

/** The Review tab's memory, restored whenever the tab opens with nothing selected. */
export const reviewMemory = {
    /** Same as the main sidebar's width setting, for the Review tab's sidebar. */
    sidebarWidth: defineNumberSetting({
        key: 'agent-storm:review-sidebar-width',
        bounds: sidebarWidth,
    }),
    /** `pullRequestRouteKey` of the last selected pull request. */
    selectedPullRequest: defineRememberedSelection('agent-storm:review:selected-pull-request'),
    /** The sidebar list that was showing last. */
    selectedQueue: defineSetting<PrQueueKind | undefined>({
        key: 'agent-storm:review:selected-queue',
        defaultValue: undefined,
        parse(raw) {
            return check.isEnumValue(raw, PrQueueKind) ? raw : undefined;
        },
        serialize(value) {
            return value;
        },
    }),
    /**
     * `pullRequestRouteKey`s of the PRs the user hid, which the sidebar moves under "Already
     * reviewed".
     */
    hiddenPullRequests: defineSetting<ReadonlyArray<string>>({
        key: 'agent-storm:review:hidden-pull-requests',
        defaultValue: [],
        parse(raw) {
            const parsed: unknown = JSON.parse(raw);
            return check.isArray(parsed) ? parsed.filter((entry) => check.isString(entry)) : [];
        },
        serialize(value) {
            return value.length ? JSON.stringify(value) : undefined;
        },
    }),
    /** Shared by every PR's Review pane. */
    conversationSortOrder: defineSetting<ConversationSortOrder>({
        key: 'agent-storm:review:conversation-sort-order',
        defaultValue: ConversationSortOrder.NewestFirst,
        parse(raw) {
            return check.isEnumValue(raw, ConversationSortOrder)
                ? raw
                : ConversationSortOrder.NewestFirst;
        },
        serialize(value) {
            return value;
        },
    }),
};
