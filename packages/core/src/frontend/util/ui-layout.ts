import {
    activityBarSaveEndpoint,
    getMemberAccess,
    hiddenPullRequestSaveEndpoint,
    parsePaneGroupKey,
    rememberedSelectionSaveEndpoint,
    tabLayoutSaveEndpoint,
    uiLayoutEndpoint,
    type SharedTabLayout,
    type TabLayoutSaveResponse,
    type TabSelection,
    type UiLayout,
} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {
    getObjectTypedKeys,
    getOrSetFromMap,
    omitObjectKeys,
    PromiseQueue,
    removeDuplicates,
    type PartialWithUndefined,
    type SelectFrom,
} from '@augment-vir/common';
import {HttpMethod} from '@rest-vir/api';
import {Observable} from 'element-vir';
import {fetchApi} from './api-client.js';
import {isDebugLogEnabled, logDebug} from './debug-log.js';
import {type FolderDataObservable} from './folder-data.js';
import {localStorageClient, type RememberedSelection} from './local-storage-client.js';
import {
    extractTabSelection,
    joinTabLayout,
    showTabKind,
    splitTabLayout,
    type TabLayout,
} from './tab-layout.js';

export type UiLayoutObservable = ReturnType<typeof createUiLayout>;

/**
 * The server's copy of the tab layouts and main tab order, so every window shows the same tabs in
 * the same places. Each window keeps its own selection, falling back to the folder's latest one
 * from any window. Changes apply here right away and save in the background; the server's revision,
 * polled with the folder list, pulls in changes made in other windows.
 */
export function createUiLayout(
    folderData: Readonly<SelectFrom<FolderDataObservable, {listen: true}>>,
) {
    const observable = new Observable<{
        /** Undefined until the first load answers. */
        layout: Readonly<UiLayout> | undefined;
        /** This window's selection in each folder it has changed one in. */
        selections: Readonly<Record<string, Readonly<TabSelection>>>;
    }>({
        defaultValue: {
            layout: undefined,
            selections: {},
        },
        /**
         * The default check calls any object it has already visited equal, and a new selection is
         * one object in both `layout.tabSelections` and `selections`, so a click matching the
         * server's selection was dropped.
         */
        equalityCheck: check.deepEquals,
    });
    const destroyObservable = observable.destroy.bind(observable);
    /** Saves go one at a time, so the server can't store an older layout after a newer one. */
    const writeQueue = new PromiseQueue();
    const joinedLayouts = new WeakMap<
        Readonly<SharedTabLayout>,
        Readonly<{
            windowSelection: Readonly<TabSelection> | undefined;
            serverSelection: Readonly<TabSelection> | undefined;
            layout: TabLayout;
        }>
    >();
    /** Selections read from local storage, so rendering doesn't parse it again each time. */
    const storedSelections = new Map<string, Readonly<TabSelection> | undefined>();
    const tracking: {
        latestLayoutRead:
            | Readonly<{
                  revision: number;
                  isFromSave?: boolean | undefined;
              }>
            | undefined;
        pendingWrites: number;
        writeGeneration: number;
        /**
         * Tabs asked for before their folder's layout exists, applied when the folder creates it.
         * Kept out of the observable since folders read them while rendering.
         */
        showRequests: Readonly<Record<string, ReadonlyArray<string>>>;
    } = {
        latestLayoutRead: undefined,
        pendingWrites: 0,
        writeGeneration: 0,
        showRequests: {},
    };

    /** Traces tab selections that revert, while debug logging is on. */
    function describeChangedFolders(
        {layout: previous, selections}: Readonly<typeof observable.value>,
        next: Readonly<UiLayout>,
    ) {
        const folders = new Set(previous && getObjectTypedKeys(previous.tabLayouts));
        getObjectTypedKeys(next.tabLayouts).forEach((folder) => {
            folders.add(folder);
        });
        getObjectTypedKeys(next.tabSelections).forEach((folder) => {
            folders.add(folder);
        });
        const changedFolders = [];
        for (const folder of folders) {
            const isSharedChanged = !check.deepEquals(
                previous?.tabLayouts[folder],
                next.tabLayouts[folder],
            );
            if (
                !isSharedChanged &&
                check.deepEquals(previous?.tabSelections[folder], next.tabSelections[folder])
            ) {
                continue;
            }
            changedFolders.push({
                folder,
                isSharedChanged,
                groupIds: getObjectTypedKeys(next.tabLayouts[folder]?.groups || {}),
                previousServerSelection: previous?.tabSelections[folder],
                serverSelection: next.tabSelections[folder],
                windowSelection: selections[folder],
            });
        }
        return changedFolders;
    }

    function setLayout(layout: Readonly<UiLayout>, source: string) {
        const previous = observable.value;
        if (!check.deepEquals(previous.layout, layout)) {
            if (isDebugLogEnabled()) {
                logDebug('uiLayout.setLayout', {
                    source,
                    changedFolders: describeChangedFolders(previous, layout),
                });
            }
            observable.setValue({
                ...previous,
                layout,
            });
        }
    }

    async function load(revision: number) {
        const request = {
            revision,
        };
        tracking.latestLayoutRead = request;
        const generation = tracking.writeGeneration;
        try {
            const layout = await fetchApi(uiLayoutEndpoint, HttpMethod.Get);
            /** A save started since this load asked is newer than its answer. */
            const isApplied =
                tracking.latestLayoutRead === request &&
                generation === tracking.writeGeneration &&
                !tracking.pendingWrites;
            logDebug('uiLayout.load', {
                revision,
                isApplied,
                pendingWrites: tracking.pendingWrites,
                isGenerationStale: generation !== tracking.writeGeneration,
            });
            if (isApplied) {
                setLayout(layout, `load revision ${revision}`);
            }
        } catch (error) {
            logDebug('uiLayout.load failed', {
                revision,
                error: String(error),
            });
            if (tracking.latestLayoutRead !== request) {
                return;
            }
            tracking.latestLayoutRead = undefined;
            if (!observable.value.layout) {
                /** Leaves the panes usable with default layouts while the server can't answer. */
                setLayout(
                    {
                        tabLayouts: {},
                        tabSelections: {},
                        mainTabOrder: [],
                        enabledActivities: {},
                        rememberedSelections: {},
                        hiddenPullRequests: [],
                    },
                    'load fallback',
                );
            }
        }
    }

    async function save(request: () => Promise<Readonly<TabLayoutSaveResponse>>) {
        tracking.pendingWrites++;
        tracking.writeGeneration++;
        try {
            const saved = await writeQueue.add(request);
            tracking.pendingWrites--;
            logDebug('uiLayout.save', {
                isApplied: !tracking.pendingWrites,
                pendingWrites: tracking.pendingWrites,
            });
            if (!tracking.pendingWrites) {
                const {uiLayoutRevision, ...layout} = saved;
                if (uiLayoutRevision != undefined) {
                    tracking.latestLayoutRead = {
                        revision: uiLayoutRevision,
                        isFromSave: true,
                    };
                }
                setLayout(layout, 'save');
            }
        } catch (error) {
            logDebug('uiLayout.save failed', {
                error: String(error),
            });
            tracking.pendingWrites--;
            /** Reloads on the next poll, putting back whatever the server kept. */
            tracking.latestLayoutRead = undefined;
        }
    }

    const removeListener = folderData.listen(true, ({live}) => {
        const revision = live?.listing.uiLayoutRevision;
        /** The layout GET filters folders for restricted accounts. */
        const needsFolderFilter =
            tracking.latestLayoutRead?.isFromSave &&
            getMemberAccess(live?.listing.user) != undefined;
        if (
            revision != undefined &&
            !tracking.pendingWrites &&
            (revision !== tracking.latestLayoutRead?.revision || needsFolderFilter)
        ) {
            void load(revision);
        }
    });

    /** `folder`'s layout with this window's selection. Undefined until the folder has one. */
    function getTabLayout(folder: string) {
        const {layout, selections} = observable.value;
        const shared = layout?.tabLayouts[folder];
        if (!shared) {
            return undefined;
        }
        const windowSelection =
            selections[folder] ||
            getOrSetFromMap(storedSelections, folder, () => {
                return localStorageClient.tabSelectionByFolder.readFolder(folder);
            });
        const serverSelection = layout.tabSelections[folder];
        const cached = joinedLayouts.get(shared);
        if (
            cached &&
            cached.windowSelection === windowSelection &&
            cached.serverSelection === serverSelection
        ) {
            return cached.layout;
        }
        const joined = joinTabLayout(shared, [
            windowSelection,
            serverSelection,
        ]);
        joinedLayouts.set(shared, {
            windowSelection,
            serverSelection,
            layout: joined,
        });
        return joined;
    }

    function updateTabLayout({
        folder,
        update,
    }: Readonly<{
        folder: string;
        /** Returning undefined or an unchanged layout saves nothing. */
        update: (current: Readonly<TabLayout> | undefined) => Readonly<TabLayout> | undefined;
    }>) {
        const current = observable.value.layout;
        const existing = getTabLayout(folder);
        const updated = current && update(existing);
        if (!current || !updated) {
            if (isDebugLogEnabled()) {
                logDebug('uiLayout.updateTabLayout skipped', {
                    folder,
                    hasLayout: !!current,
                    caller: new Error('caller').stack?.split('\n').slice(2, 6),
                });
            }
            return;
        } else if (updated === existing) {
            return;
        }
        const {shared, selection} = splitTabLayout(updated);
        const isSharedChanged = !check.deepEquals(current.tabLayouts[folder], shared);
        const existingSelection = existing && extractTabSelection(existing);
        /**
         * Compared with what's shown rather than with this window's own selection, so a window
         * following the folder's latest selection keeps following it through layout changes.
         */
        const isSelectionChanged = !check.deepEquals(existingSelection, selection);
        if (!isSharedChanged && !isSelectionChanged) {
            return;
        }
        if (isDebugLogEnabled()) {
            logDebug('uiLayout.updateTabLayout', {
                folder,
                isSharedChanged,
                isSelectionChanged,
                existingSelection,
                selection,
                caller: new Error('caller').stack?.split('\n').slice(2, 6),
            });
        }
        if (isSelectionChanged) {
            localStorageClient.tabSelectionByFolder.writeFolder({
                folder,
                value: selection,
            });
        }
        /** Queued first, so a write that a listener makes is saved after this one. */
        void save(() => {
            return fetchApi(tabLayoutSaveEndpoint, HttpMethod.Put, {
                requestData: {
                    ...parsePaneGroupKey(folder),
                    layout: isSharedChanged ? shared : undefined,
                    selection: isSelectionChanged ? selection : undefined,
                },
            });
        });
        observable.setValue({
            layout: {
                ...current,
                tabLayouts: isSharedChanged
                    ? {
                          ...current.tabLayouts,
                          [folder]: shared,
                      }
                    : current.tabLayouts,
                tabSelections: isSelectionChanged
                    ? {
                          ...current.tabSelections,
                          [folder]: selection,
                      }
                    : current.tabSelections,
            },
            selections: isSelectionChanged
                ? {
                      ...observable.value.selections,
                      [folder]: selection,
                  }
                : observable.value.selections,
        });
        if (isDebugLogEnabled()) {
            const joinedAfter = getTabLayout(folder);
            logDebug('uiLayout.updateTabLayout applied', {
                folder,
                windowSelection: observable.value.selections[folder],
                serverSelection: observable.value.layout?.tabSelections[folder],
                joinedSelection: joinedAfter && extractTabSelection(joinedAfter),
                sharedGroups: observable.value.layout?.tabLayouts[folder]?.groups,
                sharedRootId: observable.value.layout?.tabLayouts[folder]?.rootId,
            });
        }
    }

    function* readRememberedValues({window, browser, key}: Readonly<RememberedSelection>) {
        const windowValue = window.read();
        if (windowValue) {
            yield windowValue;
        }
        const browserValue = browser.read();
        if (browserValue) {
            yield browserValue;
        }
        const savedValue = observable.value.layout?.rememberedSelections[key];
        if (savedValue) {
            yield savedValue;
        }
    }

    return Object.assign(observable, {
        getTabLayout,
        updateTabLayout,
        /** Saves whichever of the vertical tab bar's order and the enabled activities is given. */
        setActivityBar({
            order,
            enabledActivities,
        }: Readonly<
            PartialWithUndefined<{
                order: ReadonlyArray<string>;
                enabledActivities: Readonly<Record<string, boolean>>;
            }>
        >) {
            const current = observable.value.layout;
            if (!current) {
                return;
            }
            const mainTabOrder =
                order && !check.deepEquals(order, current.mainTabOrder)
                    ? [...order]
                    : current.mainTabOrder;
            const nextEnabledActivities =
                enabledActivities && !check.deepEquals(current.enabledActivities, enabledActivities)
                    ? {
                          ...enabledActivities,
                      }
                    : current.enabledActivities;
            if (
                mainTabOrder === current.mainTabOrder &&
                nextEnabledActivities === current.enabledActivities
            ) {
                return;
            }
            setLayout(
                {
                    ...current,
                    mainTabOrder,
                    enabledActivities: nextEnabledActivities,
                },
                'setActivityBar',
            );
            void save(() => {
                return fetchApi(activityBarSaveEndpoint, HttpMethod.Put, {
                    requestData: {
                        order: order ? mainTabOrder : undefined,
                        enabledActivities: enabledActivities ? nextEnabledActivities : undefined,
                    },
                });
            });
        },
        /**
         * `memory`'s remembered values, most specific first: this window's, this browser's latest,
         * then the server's. The caller uses the first one that still exists.
         */
        readRemembered(memory: Readonly<RememberedSelection>) {
            return [...readRememberedValues(memory)];
        },
        findRemembered<Result>(
            memory: Readonly<RememberedSelection>,
            select: (value: string) => Result | undefined,
        ) {
            for (const value of readRememberedValues(memory)) {
                const result = select(value);
                if (result != undefined) {
                    return result;
                }
            }
            return undefined;
        },
        /** Remembers `value` at every level of `memory`. `undefined` forgets it at every level. */
        rememberSelection({
            memory,
            value,
        }: Readonly<{
            memory: Readonly<RememberedSelection>;
            value: string | undefined;
        }>) {
            memory.window.write(value);
            memory.browser.write(value);
            const current = observable.value.layout;
            if (current?.rememberedSelections[memory.key] === value) {
                return;
            }
            if (current) {
                setLayout(
                    {
                        ...current,
                        rememberedSelections: value
                            ? {
                                  ...current.rememberedSelections,
                                  [memory.key]: value,
                              }
                            : omitObjectKeys(current.rememberedSelections, [
                                  memory.key,
                              ]),
                    },
                    'rememberSelection',
                );
            }
            void save(() => {
                return fetchApi(rememberedSelectionSaveEndpoint, HttpMethod.Put, {
                    requestData: {
                        key: memory.key,
                        value: value || '',
                    },
                });
            });
        },
        setPullRequestHidden({
            key,
            isHidden,
        }: Readonly<{
            /** An entry of `UiLayout`'s `hiddenPullRequests`. */
            key: string;
            isHidden: boolean;
        }>) {
            const current = observable.value.layout;
            if (current) {
                setLayout(
                    {
                        ...current,
                        hiddenPullRequests: isHidden
                            ? removeDuplicates([
                                  ...current.hiddenPullRequests,
                                  key,
                              ])
                            : current.hiddenPullRequests.filter((hiddenKey) => hiddenKey !== key),
                    },
                    'setPullRequestHidden',
                );
            }
            void save(() => {
                return fetchApi(hiddenPullRequestSaveEndpoint, HttpMethod.Put, {
                    requestData: {
                        key,
                        isHidden,
                    },
                });
            });
        },
        /**
         * Shows a tab of `kind` in a folder's layout (see {@link showTabKind}), or once the folder
         * creates its layout when it has none yet. Requests made before then are all applied, in
         * order, so the last one decides the active group.
         */
        showPaneTab({
            folder,
            kind,
        }: Readonly<{
            folder: string;
            kind: string;
        }>) {
            if (observable.value.layout?.tabLayouts[folder]) {
                updateTabLayout({
                    folder,
                    update(current) {
                        return current && showTabKind(current, kind);
                    },
                });
            } else {
                tracking.showRequests = {
                    ...tracking.showRequests,
                    [folder]: [
                        ...(tracking.showRequests[folder] || []),
                        kind,
                    ],
                };
            }
        },
        /** The tabs asked for by `showPaneTab` before `folder`'s layout existed, cleared on read. */
        takeShowRequests(folder: string) {
            const kinds = tracking.showRequests[folder] || [];
            tracking.showRequests = omitObjectKeys(tracking.showRequests, [
                folder,
            ]);
            return kinds;
        },
        destroy() {
            removeListener();
            destroyObservable();
        },
    });
}
