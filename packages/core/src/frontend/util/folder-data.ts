import {
    foldersEndpoint,
    settingsEndpoint,
    updateCheckEndpoint,
    type FolderInfo,
    type Settings,
    type UpdateStatus,
} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {extractErrorMessage, type PartialWithUndefined} from '@augment-vir/common';
import {HttpMethod} from '@rest-vir/api';
import {convertDuration, type AnyDuration} from 'date-vir';
import {Observable} from 'element-vir';
import {fetchApi} from './api-client.js';
import {reloadOnce} from './backend-watchdog.js';
import {setDebugLogEnabled} from './debug-log.js';
import {localStorageClient, type SidebarSnapshot} from './local-storage-client.js';

export type FolderData = PartialWithUndefined<{
    /** The server's answers from this page load. */
    live: {
        listing: Awaited<
            ReturnType<typeof fetchApi<typeof foldersEndpoint, typeof HttpMethod.Get>>
        >;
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

/**
 * The entry script this page loaded, which the server reports as `frontendBuildId` for the build it
 * now serves. Undefined outside a built page, such as in tests.
 */
function readOwnFrontendBuildId() {
    return (
        globalThis.document.querySelector('script[type="module"][src]')?.getAttribute('src') ||
        undefined
    );
}

export type FolderDataObservable = ReturnType<typeof createFolderData>;

/** The server re-checks for updates on its own schedule, so asking more often finds nothing new. */
const updateCheckInterval: AnyDuration = {
    minutes: 5,
};

/**
 * Polls the server's folder list, settings, and update status for the whole app, so every sidebar
 * and `vir-app` share one set of requests. The settings are only fetched again when the folder list
 * reports a new revision, and the update status on its own slower schedule. Published results
 * notify listeners even when the data matches, so polling clears sidebar action errors. A later
 * result supersedes any pending results from earlier requests.
 */
export function createFolderData() {
    const observable = new Observable<FolderData>({
        equalityCheck: undefined,
        defaultValue: {
            snapshot: localStorageClient.sidebarSnapshot.read(),
            folderInfo: new Map(),
        },
    });
    const destroyObservable = observable.destroy.bind(observable);
    const fetched: {
        settings: Settings | undefined;
        settingsRevision: number;
        accountSettingsRevision: number | undefined;
        updateStatus: UpdateStatus | undefined;
        updateCheckedAtMs: number;
    } = {
        settings: undefined,
        settingsRevision: 0,
        accountSettingsRevision: undefined,
        updateStatus: undefined,
        updateCheckedAtMs: 0,
    };
    let startedRefreshCount = 0;
    let lastHandledRefresh = 0;
    let isDestroyed = false;

    async function refreshUpdateStatus() {
        const checkedAtMs = Date.now();
        if (
            checkedAtMs - fetched.updateCheckedAtMs <
            convertDuration(updateCheckInterval, {
                milliseconds: true,
            }).milliseconds
        ) {
            return;
        }
        fetched.updateCheckedAtMs = checkedAtMs;
        const updateStatus = await fetchApi(updateCheckEndpoint, HttpMethod.Get).catch(
            () => undefined,
        );
        if (checkedAtMs !== fetched.updateCheckedAtMs || isDestroyed) {
            return;
        }
        fetched.updateStatus = updateStatus;
        const {live} = observable.value;
        if (live && !check.deepEquals(live.updateStatus, updateStatus)) {
            observable.setValue({
                ...observable.value,
                live: {
                    ...live,
                    updateStatus,
                },
            });
        }
    }

    function isStale(refreshNumber: number) {
        return isDestroyed || refreshNumber < lastHandledRefresh;
    }

    async function refresh() {
        if (isDestroyed) {
            return;
        }
        const refreshNumber = ++startedRefreshCount;
        try {
            const listingRead = fetchApi(foldersEndpoint, HttpMethod.Get);
            void refreshUpdateStatus();
            const listing = await listingRead;
            if (isStale(refreshNumber)) {
                return;
            } else if (
                listing.frontendBuildId &&
                listing.frontendBuildId !== readOwnFrontendBuildId()
            ) {
                lastHandledRefresh = refreshNumber;
                reloadOnce();
                return;
            }
            /**
             * Fetched after the listing, so a change landing in between shows up as a newer
             * revision next poll.
             */
            const settings =
                fetched.settings &&
                fetched.settingsRevision === listing.settingsRevision &&
                fetched.accountSettingsRevision === listing.accountSettingsRevision
                    ? fetched.settings
                    : await fetchApi(settingsEndpoint, HttpMethod.Get);
            if (isStale(refreshNumber)) {
                return;
            }
            lastHandledRefresh = refreshNumber;
            fetched.settings = settings;
            fetched.settingsRevision = listing.settingsRevision;
            fetched.accountSettingsRevision = listing.accountSettingsRevision;
            setDebugLogEnabled(!!settings.enableDebugLogs);
            const snapshot = {
                folders: listing.folders,
                repos: listing.repos,
                settings,
            };
            const isSnapshotUnchanged = check.deepEquals(observable.value.snapshot, snapshot);
            if (!isSnapshotUnchanged) {
                localStorageClient.sidebarSnapshot.write(snapshot);
            }
            observable.setValue({
                live: {
                    listing,
                    settings,
                    updateStatus: fetched.updateStatus,
                },
                snapshot,
                folderInfo:
                    isSnapshotUnchanged &&
                    observable.value.folderInfo.size === listing.folders.length
                        ? observable.value.folderInfo
                        : new Map(
                              listing.folders.map((folder) => {
                                  return [
                                      folder.path,
                                      folder,
                                  ];
                              }),
                          ),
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
        }
    }

    void refresh();
    const pollHandle = setInterval(
        () => {
            void refresh();
        },
        convertDuration(
            {
                seconds: 2,
            },
            {
                milliseconds: true,
            },
        ).milliseconds,
    );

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
            destroyObservable();
        },
    });
}
