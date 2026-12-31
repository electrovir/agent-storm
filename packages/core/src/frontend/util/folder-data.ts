import {
    foldersEndpoint,
    settingsEndpoint,
    updateCheckEndpoint,
    type FolderInfo,
    type Settings,
    type UpdateStatus,
} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {
    extractErrorMessage,
    getObjectTypedKeys,
    getOrSet,
    type PartialWithUndefined,
    type SelectFrom,
} from '@augment-vir/common';
import {HttpMethod} from '@rest-vir/api';
import {type AnyDuration} from 'date-vir';
import {Observable} from 'element-vir';
import {fetchApi} from './api-client.js';
import {readLoginState} from './auth.js';
import {reloadOnce} from './backend-watchdog.js';
import {setDebugLogEnabled} from './debug-log.js';
import {localStorageClient, type SidebarSnapshot} from './local-storage-client.js';

type FolderListing = Awaited<
    ReturnType<typeof fetchApi<typeof foldersEndpoint, typeof HttpMethod.Get>>
>;
type FolderSettingsSnapshot = Readonly<
    SelectFrom<FolderListing, {settingsRevision: true; accountSettingsRevision: true}> & {
        value: Settings;
    }
>;

const sidebarKeysByRow = new WeakMap<object, ReadonlyArray<PropertyKey>>();

/** The return type is explicit because comparisons recurse into nested JSON. */
function areSidebarValuesEqual({
    previous,
    next,
}: Readonly<{
    previous: unknown;
    next: unknown;
}>): boolean {
    if (Object.is(previous, next)) {
        return true;
    } else if (check.isArray(previous) && check.isArray(next)) {
        if (previous.length !== next.length) {
            return false;
        }
        let index = 0;
        while (index < next.length) {
            if (
                !areSidebarValuesEqual({
                    previous: previous[index],
                    next: next[index],
                })
            ) {
                return false;
            }
            index++;
        }
        return true;
    } else if (check.isPlainObject(previous) && check.isPlainObject(next)) {
        const cachedKeys = sidebarKeysByRow.get(previous);
        const previousKeys = cachedKeys || getObjectTypedKeys(previous);
        if (!cachedKeys) {
            sidebarKeysByRow.set(previous, previousKeys);
        }
        const nextKeys = getObjectTypedKeys(next);
        if (previousKeys.length !== nextKeys.length) {
            return false;
        }
        let index = 0;
        for (const key of nextKeys) {
            if (key !== previousKeys[index++] && !Object.hasOwn(previous, key)) {
                return false;
            }
            const previousValue = previous[key];
            const nextValue = next[key];
            if (
                !Object.is(previousValue, nextValue) &&
                !areSidebarValuesEqual({
                    previous: previousValue,
                    next: nextValue,
                })
            ) {
                return false;
            }
        }
        return true;
    } else {
        return check.deepEquals(previous, next);
    }
}

export type FolderData = PartialWithUndefined<{
    /** The server's answers from this page load. */
    live: {
        listing: FolderListing;
        settings: Settings;
        /** Undefined when the update check itself failed. */
        updateStatus: UpdateStatus | undefined;
    };
    /**
     * The last answer from any page load, stored in localStorage rather than IndexedDB because
     * localStorage reads synchronously, so the sidebars paint their lists on the very first frame.
     */
    snapshot: SidebarSnapshot;
    loadError: string;
}> & {
    /** This page load's folder list by absolute path, so empty until the first poll answers. */
    folderInfo: ReadonlyMap<string, FolderInfo>;
};

function readFrontendBuildId(
    page: Readonly<
        SelectFrom<
            Document,
            {
                querySelector: true;
            }
        >
    >,
) {
    return page.querySelector('script[type="module"][src]')?.getAttribute('src') || undefined;
}

/**
 * Whether the server serves a different build than the page that loaded `ownBuildId`. Reads
 * `index.html` itself rather than the listing's `frontendBuildId`, because an outdated page can
 * fail its shape check on every listing and so never see that field. False when `index.html` can't
 * be read.
 */
export async function isServedBuildOutdated(ownBuildId: string | undefined) {
    if (!ownBuildId) {
        return false;
    }
    const response = await globalThis.fetch('/', {
        cache: 'no-store',
    });
    if (!response.ok) {
        return false;
    }
    const servedBuildId = readFrontendBuildId(
        new DOMParser().parseFromString(await response.text(), 'text/html'),
    );
    return !!servedBuildId && servedBuildId !== ownBuildId;
}

export type FolderDataObservable = ReturnType<typeof createFolderData>;

/** The server re-checks for updates on its own schedule, so asking more often finds nothing new. */
const updateCheckInterval = {
    milliseconds: 5 * 60_000,
} as const satisfies AnyDuration;

const folderPollInterval = {
    milliseconds: 2000,
} as const satisfies AnyDuration;

/**
 * Polls the server's folder list, settings, and update status for the whole app, so every sidebar
 * and `vir-app` share one set of requests. The settings are only fetched again when the folder list
 * reports a new revision, and the update status on its own slower schedule. Published results
 * notify listeners even when the data matches, so polling clears sidebar action errors. A later
 * result supersedes any pending results from earlier requests.
 */
export function createFolderData() {
    const user = readLoginState().user;
    const saved = user && localStorageClient.sidebarSnapshot.read();
    const observable = new Observable<FolderData>({
        equalityCheck: undefined,
        defaultValue: {
            snapshot: saved && check.deepEquals(saved.user, user) ? saved : undefined,
            folderInfo: new Map(),
        },
    });
    const destroyObservable = observable.destroy.bind(observable);
    const ownFrontendBuild: {id?: string | undefined} = {};
    /**
     * The entry script this page loaded, which the server reports as `frontendBuildId` for the
     * build it now serves. Undefined outside a built page, such as in tests.
     */
    function readCachedBuildId() {
        return getOrSet(ownFrontendBuild, 'id', () => readFrontendBuildId(globalThis.document));
    }
    const fetched: {
        settings: FolderSettingsSnapshot | undefined;
        updateStatus: UpdateStatus | undefined;
        lastUpdateCheck: Readonly<{startedAtMs: number}> | undefined;
    } = {
        settings: undefined,
        updateStatus: undefined,
        lastUpdateCheck: undefined,
    };
    const pendingSettings = new Map<string, Promise<FolderSettingsSnapshot>>();
    let startedRefreshCount = 0;
    let lastHandledRefresh = 0;
    let lastRefreshStartedAt = 0;
    let isDestroyed = false;

    async function refreshUpdateStatus(checkedAtMs: number) {
        const updateCheck = {
            startedAtMs: checkedAtMs,
        };
        fetched.lastUpdateCheck = updateCheck;
        const updateStatus = await fetchApi(updateCheckEndpoint, HttpMethod.Get).catch(
            () => undefined,
        );
        if (updateCheck !== fetched.lastUpdateCheck || isDestroyed) {
            return;
        }
        const {live} = observable.value;
        const previousStatus = live ? live.updateStatus : fetched.updateStatus;
        const hasStatusChanged = !check.deepEquals(previousStatus, updateStatus);
        fetched.updateStatus = hasStatusChanged ? updateStatus : previousStatus;
        if (live && hasStatusChanged) {
            observable.setValue({
                ...observable.value,
                live: {
                    ...live,
                    updateStatus,
                },
            });
        }
    }

    function readSettings({
        settingsRevision,
        accountSettingsRevision,
    }: Readonly<
        SelectFrom<FolderListing, {settingsRevision: true; accountSettingsRevision: true}>
    >) {
        const accountRevision = accountSettingsRevision ?? undefined;
        if (
            fetched.settings?.settingsRevision === settingsRevision &&
            fetched.settings.accountSettingsRevision === accountRevision
        ) {
            return fetched.settings;
        }
        const revision = `${settingsRevision}:${accountRevision ?? ''}`;
        const pending = pendingSettings.get(revision);
        if (pending) {
            return pending;
        }
        const response = fetchApi(settingsEndpoint, HttpMethod.Get).then(
            (value) => {
                pendingSettings.delete(revision);
                return {
                    settingsRevision,
                    accountSettingsRevision: accountRevision,
                    value,
                };
            },
            (error: unknown) => {
                pendingSettings.delete(revision);
                throw error;
            },
        );
        pendingSettings.set(revision, response);
        return response;
    }

    function isStale(refreshNumber: number) {
        return isDestroyed || refreshNumber < lastHandledRefresh;
    }

    async function refresh() {
        if (isDestroyed) {
            return;
        }
        const refreshNumber = ++startedRefreshCount;
        lastRefreshStartedAt = performance.now();
        try {
            const listingRead = fetchApi(foldersEndpoint, HttpMethod.Get);
            const checkedAtMs = Date.now();
            const previousCheckAtMs = fetched.lastUpdateCheck?.startedAtMs;
            if (
                previousCheckAtMs == undefined ||
                checkedAtMs < previousCheckAtMs ||
                checkedAtMs - previousCheckAtMs >= updateCheckInterval.milliseconds
            ) {
                void refreshUpdateStatus(checkedAtMs);
            }
            const listing = await listingRead;
            if (isStale(refreshNumber)) {
                return;
            } else if (
                (listing.user && !check.deepEquals(readLoginState().user, listing.user)) ||
                (listing.frontendBuildId && listing.frontendBuildId !== readCachedBuildId())
            ) {
                lastHandledRefresh = refreshNumber;
                reloadOnce();
                return;
            }
            const settingsRead = readSettings(listing);
            const settingsSnapshot = check.isPromise(settingsRead)
                ? await settingsRead
                : settingsRead;
            if (isStale(refreshNumber)) {
                return;
            }
            lastHandledRefresh = refreshNumber;
            fetched.settings = settingsSnapshot;
            const settings = settingsSnapshot.value;
            setDebugLogEnabled(!!settings.enableDebugLogs);
            const previous = observable.value;
            const previousSnapshot = previous.snapshot;
            const firstChangedFolderIndex =
                previousSnapshot?.folders.length === listing.folders.length
                    ? listing.folders.findIndex((folder, index) => {
                          return !areSidebarValuesEqual({
                              previous: previousSnapshot.folders[index],
                              next: folder,
                          });
                      })
                    : 0;
            const isFolderListUnchanged =
                check.isDefined(previousSnapshot) && firstChangedFolderIndex === -1;
            const isRepoListUnchanged =
                check.isDefined(previousSnapshot) &&
                areSidebarValuesEqual({
                    previous: previousSnapshot.repos,
                    next: listing.repos,
                });
            const snapshot =
                isFolderListUnchanged &&
                isRepoListUnchanged &&
                previousSnapshot.settings === settings
                    ? previousSnapshot
                    : {
                          user: listing.user,
                          folders: isFolderListUnchanged
                              ? previousSnapshot.folders
                              : listing.folders,
                          repos: isRepoListUnchanged ? previousSnapshot.repos : listing.repos,
                          settings,
                      };
            if (
                snapshot !== previousSnapshot &&
                (!isFolderListUnchanged ||
                    !isRepoListUnchanged ||
                    !(previous.live
                        ? check.deepEquals(previousSnapshot.settings, settings)
                        : check.deepEquals(previousSnapshot, snapshot)))
            ) {
                localStorageClient.sidebarSnapshot.write(snapshot);
            }
            const hasCompletePreviousFolderInfo =
                previous.folderInfo.size === previousSnapshot?.folders.length;
            const previousFoldersByPath = previous.folderInfo.size
                ? previous.folderInfo
                : undefined;
            const folderInfo =
                isFolderListUnchanged && previous.folderInfo.size === listing.folders.length
                    ? previous.folderInfo
                    : listing.folders.reduce((folderInfoByPath, folder, index) => {
                          const previousFolder = previousFoldersByPath?.get(folder.path);
                          if (
                              previousFolder &&
                              ((hasCompletePreviousFolderInfo && index < firstChangedFolderIndex) ||
                                  areSidebarValuesEqual({
                                      previous: previousFolder,
                                      next: folder,
                                  }))
                          ) {
                              return folderInfoByPath.set(folder.path, previousFolder);
                          }
                          return folderInfoByPath.set(
                              folder.path,
                              previousFolder &&
                                  folder.sessionStatuses.length &&
                                  areSidebarValuesEqual({
                                      previous: previousFolder.sessionStatuses,
                                      next: folder.sessionStatuses,
                                  })
                                  ? {
                                        ...folder,
                                        sessionStatuses: previousFolder.sessionStatuses,
                                    }
                                  : folder,
                          );
                      }, new Map<FolderInfo['path'], FolderInfo>());
            observable.setValue({
                live: {
                    listing,
                    settings,
                    updateStatus: fetched.updateStatus,
                },
                snapshot,
                folderInfo,
            });
        } catch (error) {
            if (isStale(refreshNumber)) {
                return;
            }
            lastHandledRefresh = refreshNumber;
            observable.setValue({
                ...observable.value,
                loadError: extractErrorMessage(error),
            });
            /** The backend may be down, which the backend watchdog handles. */
            if (await isServedBuildOutdated(readCachedBuildId()).catch(() => false)) {
                reloadOnce();
            }
        }
    }

    const pageDocument = check.isUndefined(globalThis.document) ? undefined : globalThis.document;
    let pollHandle: ReturnType<typeof setInterval> | undefined;

    function pollWhenVisible() {
        /** Give a slow refresh another interval without letting a stuck request stop polling. */
        if (
            !pageDocument?.hidden &&
            (lastHandledRefresh === startedRefreshCount ||
                performance.now() - lastRefreshStartedAt >= 2 * folderPollInterval.milliseconds)
        ) {
            void refresh();
        }
    }

    function updatePolling() {
        clearInterval(pollHandle);
        if (pageDocument?.hidden) {
            pollHandle = undefined;
            return;
        }
        pollHandle = setInterval(pollWhenVisible, folderPollInterval.milliseconds);
        if (performance.now() - lastRefreshStartedAt >= folderPollInterval.milliseconds) {
            pollWhenVisible();
        }
    }

    void refresh();
    updatePolling();
    pageDocument?.addEventListener('visibilitychange', updatePolling);

    return Object.assign(observable, {
        refresh,
        /** Drops folders from `folderInfo` right away, rather than waiting for the next poll. */
        removeFolders(folderPaths: ReadonlyArray<string>) {
            observable.setValue({
                ...observable.value,
                folderInfo: new Map(
                    [...observable.value.folderInfo].filter(([folderPath]) => {
                        return !folderPaths.includes(folderPath);
                    }),
                ),
            });
        },
        destroy() {
            /** A refresh can finish after its timer is cleared. */
            isDestroyed = true;
            clearInterval(pollHandle);
            pageDocument?.removeEventListener('visibilitychange', updatePolling);
            destroyObservable();
        },
    });
}
