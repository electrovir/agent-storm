import {
    getMemberAccess,
    isOwnedByUser,
    savedRepoShape,
    type PublicUser,
    type SavedRepo,
} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {
    extractErrorMessage,
    filterMap,
    getEnumValues,
    getObjectTypedEntries,
    getObjectTypedKeys,
    getObjectTypedValues,
    getOrSetFromMap,
    log,
    mapEnumToObject,
    mapObjectValues,
    omitObjectKeys,
    typedObjectFromEntries,
    wrapInTry,
    type SelectFrom,
} from '@augment-vir/common';
import {readFileIfExists} from '@augment-vir/node';
import {createCoalescedFileWriter, normalizePath, writeFileAtomically} from 'agent-storm-util';
import {convertDuration, type AnyDuration} from 'date-vir';
import {rm} from 'node:fs/promises';
import {isAbsolute} from 'node:path';
import {checkValidShape, defineShape, parseJsonWithShape} from 'object-shape-tester';
import {addSavedRepo, updateAppState} from './app-state.js';
import {appStatePath, folderActivityPath, userActivityPath} from './file-paths.js';
import {unknownObjectShape} from './unknown-object-shape.js';

/** What an activity timestamp marks. */
export enum ActivityKind {
    /** The last keystroke the user sent to one of a folder's panes. Keyed by folder. */
    Folder = 'folders',
    /** The last time the user opened a repo or one of its worktrees. Keyed by the repo's path. */
    Repo = 'repos',
    /** When the user hid a repo from the sidebar. Keyed by the repo's path. */
    Hidden = 'hidden',
}

/**
 * Path → milliseconds since epoch. Keys are normalized (see {@link normalizePath}) to match the
 * session store, so `~/foo` and `/Users/x/foo` can't accumulate two timestamps for the same
 * directory.
 */
type Timestamps = Readonly<Record<string, number>>;

type Activity = Readonly<Record<ActivityKind, Timestamps>>;

type ActivityStore = Readonly<{
    /** Activity from before accounts existed, and from the server's own work. Admins see it. */
    unowned: Activity;
    byUser: Readonly<Record<string, Activity>>;
}>;

function createEmptyActivity(): Activity {
    return mapEnumToObject(ActivityKind, () => {
        return {};
    });
}

function createEmptyStore(): ActivityStore {
    return {
        unowned: createEmptyActivity(),
        byUser: {},
    };
}

/**
 * A keystroke arrives per character typed, so the disk write is debounced rather than fired per
 * stamp. Losing up to this much of a timestamp's precision to a crash is irrelevant to a sort order
 * measured in minutes.
 */
const persistDebounce: AnyDuration = {
    seconds: 10,
};

const storeState: {
    store: ActivityStore;
    /**
     * Whether {@link loadFolderActivity} has run. Nothing is written to disk before it has: a
     * process that stamps without loading first (a test importing this module, say) holds an empty
     * store, and persisting that would erase the user's real history.
     */
    loaded: boolean;
    persistTimeout: ReturnType<typeof setTimeout> | undefined;
} = {
    store: createEmptyStore(),
    loaded: false,
    persistTimeout: undefined,
};

const writeActivity = createCoalescedFileWriter({
    path: userActivityPath,
    readContents() {
        return JSON.stringify(storeState.store, undefined, 4);
    },
});

function parseTimestamps(value: unknown): Timestamps {
    if (!checkValidShape(value, unknownObjectShape)) {
        return {};
    }
    /** Filled in place, with no entries array for `typedObjectFromEntries`. */
    const timestamps: Record<string, number> = {};
    getObjectTypedKeys(value).forEach((path) => {
        const timestamp = value[path];
        if (
            check.isString(path) &&
            check.isNumber(timestamp) &&
            Number.isFinite(timestamp) &&
            timestamp > 0
        ) {
            timestamps[normalizePath(path)] = timestamp;
        }
    });
    return timestamps;
}

function parseActivity(value: unknown): Activity {
    if (!checkValidShape(value, unknownObjectShape)) {
        return createEmptyActivity();
    }
    return mapEnumToObject(ActivityKind, (kind) => {
        return parseTimestamps(value[kind]);
    });
}

/**
 * Parse whatever is on disk, dropping anything malformed. A corrupt file costs the user their sort
 * order until they use each folder again, which is recoverable; throwing here would take the
 * backend down over a cache file, which is not.
 */
export function parseActivityStore(contents: string): ActivityStore {
    const parsed: unknown = wrapInTry(() => JSON.parse(contents) as unknown, {
        fallbackValue: undefined,
    });
    if (!checkValidShape(parsed, unknownObjectShape)) {
        return createEmptyStore();
    }
    return {
        unowned: parseActivity(parsed.unowned),
        byUser: checkValidShape(parsed.byUser, unknownObjectShape)
            ? typedObjectFromEntries(
                  filterMap(
                      getObjectTypedEntries(parsed.byUser),
                      ([
                          userId,
                          activity,
                      ]) => {
                          return check.isString(userId)
                              ? ([
                                    userId,
                                    parseActivity(activity),
                                ] as const)
                              : undefined;
                      },
                      check.isDefined,
                  ),
              )
            : {},
    };
}

/** The repo list as saved before repo activity moved here, with each repo's activity. */
const legacyAppStateShape = defineShape({
    repos: [savedRepoShape],
});

/**
 * Builds the store from the activity kept before it was tracked per account: the folder activity
 * file, and each saved repo's `lastInteractedAtMs`. All of it becomes unowned, so admins keep it.
 */
async function migrateLegacyActivity(): Promise<ActivityStore> {
    const legacyFolders = await readFileIfExists(folderActivityPath);
    const appStateContents = await readFileIfExists(appStatePath);
    const legacyRepos = appStateContents
        ? parseJsonWithShape(appStateContents, legacyAppStateShape).repos
        : [];
    const store: ActivityStore = {
        unowned: {
            [ActivityKind.Folder]: parseTimestamps(
                wrapInTry(() => JSON.parse(legacyFolders || '{}') as unknown, {
                    fallbackValue: undefined,
                }),
            ),
            [ActivityKind.Repo]: parseTimestamps(
                typedObjectFromEntries(
                    legacyRepos.map((repo) => {
                        return [
                            repo.path,
                            repo.lastInteractedAtMs,
                        ];
                    }),
                ),
            ),
            [ActivityKind.Hidden]: {},
        },
        byUser: {},
    };
    await writeFileAtomically({
        path: userActivityPath,
        contents: JSON.stringify(store, undefined, 4),
    });
    await updateAppState((state) => {
        if (!legacyRepos.some((repo) => repo.lastInteractedAtMs)) {
            return undefined;
        }
        return {
            ...state,
            repos: state.repos.map((repo) => {
                return {
                    path: repo.path,
                };
            }),
        };
    });
    await rm(folderActivityPath, {
        force: true,
    });
    return store;
}

/**
 * Loads the store, first migrating the activity kept before it was tracked per account. Must run
 * before anything else saves the app state, which drops the repo activity this migrates.
 */
export async function loadFolderActivity(): Promise<void> {
    const contents = await readFileIfExists(userActivityPath);
    storeState.store =
        contents == undefined ? await migrateLegacyActivity() : parseActivityStore(contents);
    storeState.loaded = true;
}

function persistStore(): void {
    if (!storeState.loaded) {
        return;
    }
    void writeActivity().catch((error: unknown) => {
        /** Best-effort: a lost write only costs sort order. */
        log.warning(`Failed to save folder activity: ${extractErrorMessage(error)}`);
    });
}

function schedulePersist(): void {
    if (storeState.persistTimeout) {
        return;
    }
    storeState.persistTimeout = setTimeout(
        () => {
            storeState.persistTimeout = undefined;
            persistStore();
        },
        convertDuration(persistDebounce, {
            milliseconds: true,
        }).milliseconds,
    );
    /** Don't hold the process open for a sort-order write. */
    storeState.persistTimeout.unref();
}

const serverActivityByStore = new WeakMap<ActivityStore, ReadonlyArray<Activity>>();

/**
 * The activity `user` sees: their own, plus the unowned activity for an admin. Undefined `user`,
 * the server's own work, sees every account's.
 */
function listVisibleActivity(user: Readonly<PublicUser> | undefined) {
    const store = storeState.store;
    if (!user) {
        return getOrSetFromMap(serverActivityByStore, store, () => {
            return [
                store.unowned,
                ...getObjectTypedValues(store.byUser),
            ];
        });
    }
    /** Runs for every poll's activity lookup, so it pushes instead of spreading temporary arrays. */
    const visibleActivity: Activity[] = [];
    if (
        isOwnedByUser({
            ownerUserId: undefined,
            user,
        })
    ) {
        visibleActivity.push(store.unowned);
        const legacyUnowned = Object.hasOwn(store.byUser, '') && store.byUser[''];
        if (legacyUnowned) {
            visibleActivity.push(legacyUnowned);
        }
    }
    const owned = user.id && Object.hasOwn(store.byUser, user.id) && store.byUser[user.id];
    if (owned) {
        visibleActivity.push(owned);
    }
    return visibleActivity;
}

/**
 * Stamps `path` as just used by `user`, or as unowned for the server's own work. Called for every
 * keystroke the user sends to a pane, so this does no I/O of its own.
 */
export function recordActivity({
    kind,
    path,
    user,
}: Readonly<{
    kind: ActivityKind;
    path: string;
    user: Readonly<PublicUser> | undefined;
}>): void {
    const activity = user
        ? storeState.store.byUser[user.id] || createEmptyActivity()
        : storeState.store.unowned;
    const normalizedPath = Object.hasOwn(activity[kind], path) ? path : normalizePath(path);
    const recordedAt = Date.now();
    if (activity[kind][normalizedPath] !== recordedAt) {
        const updated: Activity = {
            ...activity,
            [kind]: {
                ...activity[kind],
                [normalizedPath]: recordedAt,
            },
        };
        storeState.store = user
            ? {
                  ...storeState.store,
                  byUser: {
                      ...storeState.store.byUser,
                      [user.id]: updated,
                  },
              }
            : {
                  ...storeState.store,
                  unowned: updated,
              };
    }
    schedulePersist();
}

function createActivityTimestampLookup(
    visibleActivity: ReadonlyArray<Activity>,
    kind: ActivityKind,
) {
    if (check.isLengthExactly(visibleActivity, 1)) {
        const timestamps = visibleActivity[0][kind];
        return (normalizedPath: string) => Math.max(0, timestamps[normalizedPath] || 0);
    } else if (check.isLengthExactly(visibleActivity, 2)) {
        const firstTimestamps = visibleActivity[0][kind];
        const secondTimestamps = visibleActivity[1][kind];
        return (normalizedPath: string) => {
            return Math.max(
                0,
                firstTimestamps[normalizedPath] || 0,
                secondTimestamps[normalizedPath] || 0,
            );
        };
    } else {
        const timestampTables = visibleActivity.map((activity) => activity[kind]);
        /** Called per folder on each poll, so no `reduce` callback is allocated per call. */
        return (normalizedPath: string) => {
            let latest = 0;
            for (const timestamps of timestampTables) {
                latest = Math.max(latest, timestamps[normalizedPath] || 0);
            }
            return latest;
        };
    }
}

export function getActivityLookup({
    user,
    kind,
    fallbackKind,
    normalizedPaths,
}: Readonly<{
    user: Readonly<PublicUser> | undefined;
    kind: ActivityKind;
    fallbackKind?: ActivityKind | undefined;
    normalizedPaths?: SelectFrom<ReadonlySet<string>, {has: true}> | undefined;
}>) {
    const visibleActivity = listVisibleActivity(user);
    if (!visibleActivity.length) {
        return () => 0;
    }
    const readPrimaryTimestamp = createActivityTimestampLookup(visibleActivity, kind);
    const readFallbackTimestamp =
        fallbackKind == undefined
            ? undefined
            : createActivityTimestampLookup(visibleActivity, fallbackKind);
    const readTimestamp = readFallbackTimestamp
        ? (path: string) => {
              return readPrimaryTimestamp(path) || readFallbackTimestamp(path);
          }
        : readPrimaryTimestamp;
    return (path: string) => {
        const isKnownNormalized = normalizedPaths?.has(path);
        const timestamp = isKnownNormalized || isAbsolute(path) ? readTimestamp(path) : undefined;
        if (timestamp || isKnownNormalized) {
            return timestamp || 0;
        }
        const normalizedPath = normalizePath(path);
        return normalizedPath === path ? 0 : readTimestamp(normalizedPath);
    };
}

/**
 * Drops the stamps of `path` that `user` sees, or every account's for the server's own work.
 * Worktree paths are derived from the worktree name, so a deleted worktree that leaves its stamp
 * behind would hand it to the next worktree created with the same name.
 */
export function forgetActivity({
    kind,
    path,
    user,
}: Readonly<{
    kind: ActivityKind;
    path: string;
    user: Readonly<PublicUser> | undefined;
}>): void {
    const folder = normalizePath(path);
    const visible = listVisibleActivity(user);
    if (!visible.some((activity) => folder in activity[kind])) {
        return;
    }
    function forget(activity: Activity): Activity {
        return folder in activity[kind] && visible.includes(activity)
            ? {
                  ...activity,
                  [kind]: omitObjectKeys(activity[kind], [folder]),
              }
            : activity;
    }
    storeState.store = {
        unowned: forget(storeState.store.unowned),
        byUser: mapObjectValues(storeState.store.byUser, (userId, activity) => {
            return forget(activity);
        }),
    };
    persistStore();
}

export function touchRepo(path: string, user: Readonly<PublicUser>) {
    recordActivity({
        kind: ActivityKind.Repo,
        path,
        user,
    });
    forgetActivity({
        kind: ActivityKind.Hidden,
        path,
        user,
    });
}

export async function addRepo(path: string, user: Readonly<PublicUser>) {
    const saved = await addSavedRepo(path);
    touchRepo(saved.path, user);
    if (storeState.loaded) {
        await writeActivity();
    }
    return saved;
}

/** Moves every account's stamps of `from` to `to`, replacing any `to` had. */
export function moveActivity({from, to}: Readonly<{from: string; to: string}>): void {
    function move(activity: Activity): Activity {
        return mapEnumToObject(ActivityKind, (kind) => {
            const timestamps = activity[kind];
            const timestamp = timestamps[from];
            return timestamp == undefined
                ? timestamps
                : {
                      ...omitObjectKeys(timestamps, [
                          from,
                      ]),
                      [to]: timestamp,
                  };
        });
    }
    storeState.store = {
        unowned: move(storeState.store.unowned),
        byUser: mapObjectValues(storeState.store.byUser, (userId, activity) => {
            return move(activity);
        }),
    };
    persistStore();
}

type SavedRepoPath = Readonly<SelectFrom<SavedRepo, {path: true}>>;

const canonicalActivityPaths = new WeakMap<SavedRepoPath, string>();
const repoActivityRows = new WeakMap<SavedRepoPath, Readonly<SavedRepo>>();

/** The saved repos visible to `user`, with their hide and repo or worktree activity timestamps. */
export function addRepoActivity({
    repos,
    user,
}: Readonly<{
    repos: ReadonlyArray<SavedRepoPath>;
    user: Readonly<PublicUser> | undefined;
}>) {
    const access = getMemberAccess(user);
    if (!repos.length || (access && !access.folders.length)) {
        return [];
    }
    const allowedRepoPaths = access && new Set(access.folders);
    const visibleActivity = listVisibleActivity(user);
    const readInteractionTimestamp = visibleActivity.length
        ? createActivityTimestampLookup(visibleActivity, ActivityKind.Repo)
        : undefined;
    const readHiddenTimestamp = visibleActivity.length
        ? createActivityTimestampLookup(visibleActivity, ActivityKind.Hidden)
        : undefined;
    function readActivityRow(repo: SavedRepoPath, path: string) {
        const shouldNormalize =
            !!readInteractionTimestamp && canonicalActivityPaths.get(repo) !== path;
        const activityPath = shouldNormalize ? normalizePath(path) : path;
        /**
         * Relative paths and home aliases can resolve differently if the process environment
         * changes.
         */
        if (shouldNormalize && activityPath === path) {
            canonicalActivityPaths.set(repo, path);
        }
        const lastInteractedAtMs = readInteractionTimestamp?.(activityPath) || undefined;
        const hiddenAtMs = readHiddenTimestamp?.(activityPath) || undefined;
        const previous = repoActivityRows.get(repo);
        if (
            previous?.path === path &&
            previous.lastInteractedAtMs === lastInteractedAtMs &&
            previous.hiddenAtMs === hiddenAtMs
        ) {
            return previous;
        }
        const row = Object.freeze({
            path,
            lastInteractedAtMs,
            hiddenAtMs,
        });
        repoActivityRows.set(repo, row);
        return row;
    }

    return filterMap(
        repos,
        (repo) => {
            const path = repo.path;
            return !allowedRepoPaths || allowedRepoPaths.has(path)
                ? readActivityRow(repo, path)
                : undefined;
        },
        check.isDefined,
    );
}

/**
 * Moves the unowned activity into `userId`'s, keeping the newer stamp of a path both have. Exported
 * for tests.
 */
export function mergeUnownedActivity({
    store,
    userId,
}: Readonly<{
    store: ActivityStore;
    userId: PublicUser['id'];
}>): ActivityStore {
    const owned = store.byUser[userId] || createEmptyActivity();
    return {
        unowned: createEmptyActivity(),
        byUser: {
            ...store.byUser,
            [userId]: mapEnumToObject(ActivityKind, (kind) => {
                return mapObjectValues(
                    {
                        ...store.unowned[kind],
                        ...owned[kind],
                    },
                    (path, timestamp) => Math.max(timestamp, store.unowned[kind][path] || 0),
                );
            }),
        },
    };
}

/** Gives `userId` the unowned activity, such as the activity kept from before accounts existed. */
export function adoptUnownedActivity(userId: PublicUser['id']): void {
    if (
        getEnumValues(ActivityKind).every(
            (kind) => !getObjectTypedKeys(storeState.store.unowned[kind]).length,
        )
    ) {
        return;
    }
    storeState.store = mergeUnownedActivity({
        store: storeState.store,
        userId,
    });
    persistStore();
}
