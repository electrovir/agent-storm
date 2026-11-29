import {isOwnedByUser, savedRepoShape, type PublicUser, type SavedRepo} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {
    extractErrorMessage,
    filterMap,
    getEnumValues,
    getObjectTypedEntries,
    getObjectTypedKeys,
    log,
    mapEnumToObject,
    mapObjectValues,
    omitObjectKeys,
    PromiseQueue,
    typedObjectFromEntries,
    wrapInTry,
} from '@augment-vir/common';
import {readFileIfExists} from '@augment-vir/node';
import {normalizePath, writeFileAtomically} from 'agent-storm-util';
import {convertDuration, type AnyDuration} from 'date-vir';
import {rm} from 'node:fs/promises';
import {defineShape, parseJsonWithShape} from 'object-shape-tester';
import {updateAppState} from './app-state.js';
import {appStatePath, folderActivityPath, userActivityPath} from './file-paths.js';

/** What an activity timestamp marks. */
export enum ActivityKind {
    /** The last keystroke the user sent to one of a folder's panes. Keyed by folder. */
    Folder = 'folders',
    /** The last time the user opened a repo or one of its worktrees. Keyed by the repo's path. */
    Repo = 'repos',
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

/** Keeps a slow write from landing after, and overwriting, a newer one. */
const persistQueue = new PromiseQueue();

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

function parseTimestamps(value: unknown): Timestamps {
    if (!check.isObject(value)) {
        return {};
    }
    return typedObjectFromEntries(
        filterMap(
            getObjectTypedEntries(value),
            ([
                path,
                timestamp,
            ]) => {
                if (
                    !check.isString(path) ||
                    !check.isNumber(timestamp) ||
                    !Number.isFinite(timestamp) ||
                    timestamp <= 0
                ) {
                    return undefined;
                }
                return [
                    normalizePath(path),
                    timestamp,
                ] as const;
            },
            check.isDefined,
        ),
    );
}

function parseActivity(value: unknown): Activity {
    return mapEnumToObject(ActivityKind, (kind) => {
        return parseTimestamps(check.isObject(value) ? value[kind] : undefined);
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
    if (!check.isObject(parsed)) {
        return createEmptyStore();
    }
    return {
        unowned: parseActivity(parsed.unowned),
        byUser: check.isObject(parsed.byUser)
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
    const contents = JSON.stringify(storeState.store, undefined, 4);
    void persistQueue
        .add(async () => {
            await writeFileAtomically({
                path: userActivityPath,
                contents,
            });
        })
        .catch((error: unknown) => {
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

/**
 * The activity `user` sees: their own, plus the unowned activity for an admin. Undefined `user`,
 * the server's own work, sees every account's.
 */
function listVisibleActivity(user: Readonly<PublicUser> | undefined) {
    return [
        ...(!user ||
        isOwnedByUser({
            ownerUserId: undefined,
            user,
        })
            ? [
                  storeState.store.unowned,
              ]
            : []),
        ...filterMap(
            getObjectTypedEntries(storeState.store.byUser),
            ([
                userId,
                activity,
            ]) => {
                return !user ||
                    isOwnedByUser({
                        ownerUserId: userId,
                        user,
                    })
                    ? activity
                    : undefined;
            },
            check.isDefined,
        ),
    ];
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
    const updated: Activity = {
        ...activity,
        [kind]: {
            ...activity[kind],
            [normalizePath(path)]: Date.now(),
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
    schedulePersist();
}

/** The newest stamp of `path` that `user` sees, or 0 for none. */
export function readActivityAtMs({
    kind,
    path,
    user,
}: Readonly<{
    kind: ActivityKind;
    path: string;
    user: Readonly<PublicUser> | undefined;
}>): number {
    const folder = normalizePath(path);
    return Math.max(0, ...listVisibleActivity(user).map((activity) => activity[kind][folder] || 0));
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
        return visible.includes(activity)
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

/**
 * A folder's `lastActivityAtMs` for `user`: its last keystroke, else, for a saved repo's own
 * folder, when they last opened or added the repo, so a freshly added repo sorts at the top.
 */
export function readFolderLastActivityAtMs({
    folder,
    user,
}: Readonly<{
    folder: string;
    user: Readonly<PublicUser> | undefined;
}>) {
    return (
        readActivityAtMs({
            kind: ActivityKind.Folder,
            path: folder,
            user,
        }) ||
        readActivityAtMs({
            kind: ActivityKind.Repo,
            path: folder,
            user,
        })
    );
}

/** The saved repos, each with when `user` last opened it or one of its worktrees. */
export function addRepoActivity({
    repos,
    user,
}: Readonly<{
    repos: ReadonlyArray<Readonly<Pick<SavedRepo, 'path'>>>;
    user: Readonly<PublicUser> | undefined;
}>): SavedRepo[] {
    return repos.map((repo) => {
        return {
            path: repo.path,
            lastInteractedAtMs:
                readActivityAtMs({
                    kind: ActivityKind.Repo,
                    path: repo.path,
                    user,
                }) || undefined,
        };
    });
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
