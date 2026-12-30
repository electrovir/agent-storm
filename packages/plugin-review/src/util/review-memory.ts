import {hiddenPullRequestSaveEndpoint} from '@agent-storm/common';
import {
    defineNumberSetting,
    defineRememberedSelection,
    defineSetting,
    fetchApi,
    sidebarWidth,
} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {awaitedForEach} from '@augment-vir/common';
import {HttpMethod} from '@rest-vir/api';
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

/** Sends the hidden PRs that this browser still holds to the server, which now owns them. */
async function migrateHiddenPullRequests() {
    const storageKey = 'agent-storm:review:hidden-pull-requests';
    try {
        const parsed: unknown = JSON.parse(globalThis.localStorage.getItem(storageKey) || '[]');
        const keys = check.isArray(parsed) ? parsed.filter((entry) => check.isString(entry)) : [];
        if (!keys.length) {
            return;
        }
        await awaitedForEach(keys, async (key) => {
            await fetchApi(hiddenPullRequestSaveEndpoint, HttpMethod.Put, {
                requestData: {
                    key,
                    isHidden: true,
                },
            });
        });
        globalThis.localStorage.removeItem(storageKey);
    } catch {
        /** Keeps the entry so the next page load retries. */
    }
}

void migrateHiddenPullRequests();
