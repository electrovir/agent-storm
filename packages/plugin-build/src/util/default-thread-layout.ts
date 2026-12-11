import {
    aiChatPaneId,
    parsePaneGroupKey,
    type SharedTabLayout,
    type UiLayout,
} from '@agent-storm/common';
import {
    addTab,
    closeTab,
    createTabId,
    createTabLayoutFromTemplate,
    listTabIds,
    selectTab,
    toNewThreadLayoutChoiceKey,
    toTabLayoutTemplate,
    updateTabState,
    type TabLayout,
    type UiLayoutObservable,
} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {getObjectTypedEntries, getObjectTypedValues} from '@augment-vir/common';
import {newThreadScope} from './build-state.js';

/**
 * The named layout a new thread in `repoPath`'s folder starts with: the folder's own choice, else
 * the one for every folder.
 */
export function findThreadLayoutName({
    repoPath,
    readChoice,
}: Readonly<{
    repoPath: string;
    readChoice: (key: string) => string | undefined;
}>) {
    return (
        readChoice(toNewThreadLayoutChoiceKey(repoPath)) || readChoice(toNewThreadLayoutChoiceKey())
    );
}

/** The saved layouts and choices new-thread drafts start from. */
export type ThreadLayoutDefaults = Readonly<Pick<UiLayout, 'namedTabLayouts' | 'tabLayoutChoices'>>;

function toChoiceReader(defaults: ThreadLayoutDefaults) {
    return (key: string) => {
        const name = defaults.tabLayoutChoices[key];
        return name && defaults.namedTabLayouts[name] ? name : undefined;
    };
}

/**
 * Whether a draft in `folder` should start over because its default changed from `previous` to
 * `next`. Only a draft still showing `previous`'s default does, so one the user set to another
 * layout keeps it.
 */
export function isDraftDefaultChanged({
    previous,
    next,
    folder,
    draftLayoutName,
}: Readonly<{
    previous: ThreadLayoutDefaults;
    next: ThreadLayoutDefaults;
    folder: string;
    /** Undefined for a draft on the built-in layout. */
    draftLayoutName: string | undefined;
}>) {
    const previousName = findThreadLayoutName({
        repoPath: folder,
        readChoice: toChoiceReader(previous),
    });
    if (draftLayoutName !== previousName) {
        return false;
    }
    const nextName = findThreadLayoutName({
        repoPath: folder,
        readChoice: toChoiceReader(next),
    });
    return (
        previousName !== nextName ||
        (!!nextName &&
            !check.deepEquals(previous.namedTabLayouts[nextName], next.namedTabLayouts[nextName]))
    );
}

/**
 * Whether a draft already shows its default in `next`, tab for tab, such as the draft whose tabs
 * were just saved over that default. Starting it over would only drop its tabs' state.
 */
export function isDraftShowingDefault({
    next,
    folder,
    draftLayout,
}: Readonly<{
    next: ThreadLayoutDefaults;
    folder: string;
    draftLayout: Readonly<TabLayout>;
}>) {
    const nextName = findThreadLayoutName({
        repoPath: folder,
        readChoice: toChoiceReader(next),
    });
    const nextTemplate = nextName && next.namedTabLayouts[nextName];
    return (
        !!nextTemplate &&
        draftLayout.layoutName === nextName &&
        check.deepEquals(toTabLayoutTemplate(draftLayout), nextTemplate)
    );
}

/** The defaults this window last saw, so a change to them can be found. */
const seenDefaults: {value: ThreadLayoutDefaults | undefined} = {
    value: undefined,
};

/**
 * Starts every new-thread draft over whose default changed since the last call (see
 * {@link isDraftDefaultChanged}), such as from Settings or the layouts modal. A draft keeps its tabs
 * until it becomes a thread, so it would otherwise keep showing the old default. Only the window
 * the user is in writes the change.
 */
export function restartFollowingDrafts({
    uiLayout,
    createDraftLayout,
}: Readonly<{
    uiLayout: UiLayoutObservable;
    createDraftLayout: (folder: string) => Readonly<TabLayout>;
}>) {
    const layout = uiLayout.value.layout;
    if (!layout) {
        return;
    }
    const previous = seenDefaults.value;
    const next: ThreadLayoutDefaults = {
        namedTabLayouts: layout.namedTabLayouts,
        tabLayoutChoices: layout.tabLayoutChoices,
    };
    if (
        previous &&
        previous.namedTabLayouts === next.namedTabLayouts &&
        previous.tabLayoutChoices === next.tabLayoutChoices
    ) {
        return;
    }
    seenDefaults.value = next;
    if (!previous || check.deepEquals(previous, next) || document.visibilityState !== 'visible') {
        return;
    }
    getObjectTypedEntries(layout.tabLayouts).forEach(
        ([
            draftKey,
            sharedDraftLayout,
        ]) => {
            const {folder, scope} = parsePaneGroupKey(draftKey);
            if (scope !== newThreadScope) {
                return;
            }
            const draftLayout = uiLayout.getTabLayout(draftKey);
            if (
                !draftLayout ||
                !isDraftDefaultChanged({
                    previous,
                    next,
                    folder,
                    draftLayoutName: sharedDraftLayout.layoutName,
                }) ||
                isDraftShowingDefault({
                    next,
                    folder,
                    draftLayout,
                })
            ) {
                return;
            }
            uiLayout.updateTabLayout({
                folder: draftKey,
                update() {
                    return createDraftLayout(folder);
                },
            });
        },
    );
}

/**
 * `layout` without its side-chat tabs, for saving as a named layout. A saved side chat would come
 * back as an empty chat tab beside the thread's real side chats, which applying a layout keeps.
 */
export function removeSideChatTabs(layout: Readonly<TabLayout>): Readonly<TabLayout> {
    return getObjectTypedValues(layout.tabs)
        .filter((tab) => tab.kind === aiChatPaneId && !!tab.state?.parentThreadId)
        .reduce((current: Readonly<TabLayout>, tab) => closeTab(current, tab.id), layout);
}

/**
 * A thread's layout from the named layout `layoutName`: its first AI Chat tab shows `threadId`, and
 * a template without one gets one, since a thread can't go without its chat. The chat tab is
 * selected, so the thread opens ready to type in. Side chats in `keptLayout` keep their tabs, since
 * nothing else opens them.
 */
export function createThreadLayoutFromTemplate({
    template,
    threadId,
    layoutName,
    keptLayout,
}: Readonly<{
    template: Readonly<SharedTabLayout>;
    threadId: string;
    layoutName: string;
    /** The thread's tabs before, if it had any. */
    keptLayout?: Readonly<TabLayout> | undefined;
}>): TabLayout {
    const sideChatTabs = keptLayout
        ? getObjectTypedValues(keptLayout.tabs).filter((tab) => {
              return tab.kind === aiChatPaneId && !!tab.state?.parentThreadId;
          })
        : [];
    const layout = sideChatTabs.reduce(
        (current: Readonly<TabLayout>, tab) => {
            return addTab(current, {
                tab,
            });
        },
        {
            ...createTabLayoutFromTemplate(template),
            layoutName,
        },
    );
    const chatTabId = listTabIds(layout).find((tabId) => {
        const tab = layout.tabs[tabId];
        return tab?.kind === aiChatPaneId && !tab.state?.parentThreadId;
    });
    if (!chatTabId) {
        return addTab(layout, {
            tab: {
                id: createTabId(aiChatPaneId),
                kind: aiChatPaneId,
                state: {
                    threadId,
                },
            },
        });
    }
    return selectTab(
        updateTabState(layout, {
            tabId: chatTabId,
            state: {
                threadId,
            },
        }),
        chatTabId,
    );
}
