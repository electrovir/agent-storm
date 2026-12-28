import {
    decidedFolderSettingsShape,
    GitHubPollingDisableReason,
    notificationShape,
    ownerAudienceShape,
    pluginDecisionRecordShape,
    pushSubscriptionShape,
    savedRepoShape,
} from '@agent-storm/common';
import {type ReadonlyDeep} from '@augment-vir/common';
import {normalizePath, readFileOrUndefined, writeFileAtomically} from 'agent-storm-util';
import {
    defineShape,
    enumShape,
    intersectShape,
    nullableShape,
    optionalShape,
    parseJsonWithShape,
    pickShape,
    recordShape,
} from 'object-shape-tester';
import {appStatePath} from './file-paths.js';
import {createQueuedFile} from './queued-file.js';

/**
 * Saved so a restart during development doesn't immediately poll GitHub again and hit the same rate
 * limit.
 */
export const githubPollingAutoDisableShape = nullableShape({
    reason: enumShape(GitHubPollingDisableReason),
    disabledUntilMs: 0,
});

/** What the app records on its own, kept out of the user's settings file. */
const appStateShape = defineShape({
    /** Each account's activity in a repo is kept in the folder activity store instead. */
    repos: [
        pickShape(savedRepoShape, {
            path: true,
        }),
    ],
    githubPollingAutoDisable: githubPollingAutoDisableShape,
    /**
     * Setup steps the user finished or skipped, or that were found already done. Missing only from
     * state saved before steps were tracked one by one, until `migrateOnboardingState` runs.
     */
    finishedOnboardingSteps: optionalShape(
        [
            '',
        ],
        {
            alsoUndefined: true,
        },
    ),
    /** What the user chose for each plugin, built-in plugins' included. */
    pluginDecisions: optionalShape([pluginDecisionRecordShape], {
        alsoUndefined: true,
    }),
    /** Folder settings files whose commands and code the user approved. */
    approvedFolderSettings: optionalShape([decidedFolderSettingsShape], {
        alsoUndefined: true,
    }),
    /** Folder settings files the user denied, so they stay ignored without asking again. */
    deniedFolderSettings: optionalShape([decidedFolderSettingsShape], {
        alsoUndefined: true,
    }),
    /** Every device that turned on push notifications. */
    pushSubscriptions: optionalShape(
        [
            intersectShape(pushSubscriptionShape, {
                /** The account that turned them on. Missing from devices subscribed before accounts. */
                ownerUserId: optionalShape('', {
                    alsoUndefined: true,
                }),
                /** Missing from devices that haven't reconnected since subscribing. */
                deviceId: optionalShape('', {
                    alsoUndefined: true,
                }),
            }),
        ],
        {
            alsoUndefined: true,
        },
    ),
    /** The device each account last had an active window on, by account id. */
    latestDeviceIds: optionalShape(
        recordShape({
            keys: '',
            values: '',
        }),
        {
            alsoUndefined: true,
        },
    ),
    /** Persistent toasts no window has dismissed yet, shown again in each window that connects. */
    notifications: optionalShape(
        [
            intersectShape(notificationShape, {
                repoPath: optionalShape('', {
                    alsoUndefined: true,
                }),
                /** The `audience` it was sent to. Missing when it went to everyone. */
                audience: optionalShape(ownerAudienceShape, {
                    alsoUndefined: true,
                }),
            }),
        ],
        {
            alsoUndefined: true,
        },
    ),
});

export type AppState = typeof appStateShape.runtimeType;

const appStateRead: {
    pending:
        | {
              contents: ReturnType<typeof readFileOrUndefined>;
              snapshot: Promise<ReadonlyDeep<AppState>> | undefined;
          }
        | undefined;
    lastSnapshot:
        | Readonly<{contents: string | undefined; value: ReadonlyDeep<AppState>}>
        | undefined;
} = {
    pending: undefined,
    lastSnapshot: undefined,
};

function readAppStateFile() {
    const reading = (appStateRead.pending ||= {
        contents: readFileOrUndefined(appStatePath).finally(() => {
            if (appStateRead.pending === reading) {
                appStateRead.pending = undefined;
            }
        }),
        snapshot: undefined,
    });
    return reading;
}

function parseAppStateContents(contents: string | undefined) {
    /** The shape hands out one shared default object, so its array isn't given to callers. */
    return contents == undefined
        ? {
              repos: [],
              githubPollingAutoDisable: null,
              finishedOnboardingSteps: [],
          }
        : parseJsonWithShape(contents, appStateShape);
}

/** A missing file is the default state. A malformed one throws rather than being replaced. */
export async function loadAppState(): Promise<AppState> {
    return parseAppStateContents(await readAppStateFile().contents);
}

/** Reuses the last read-only snapshot when a fresh read finds the same contents. */
export function loadAppStateSnapshot(): Promise<ReadonlyDeep<AppState>> {
    const reading = readAppStateFile();
    reading.snapshot ||= reading.contents.then((contents) => {
        const cached = appStateRead.lastSnapshot;
        if (cached && cached.contents === contents) {
            return cached.value;
        }
        const value = parseAppStateContents(contents);
        appStateRead.lastSnapshot = {
            contents,
            value,
        };
        return value;
    });
    return reading.snapshot;
}

const savedRepoPathsByList = new WeakMap<ReadonlyDeep<AppState['repos']>, ReadonlySet<string>>();

/** Whether the current app-state file lists this exact repo path. */
export async function hasSavedRepoPath(path: string) {
    const {repos} = await loadAppStateSnapshot();
    const cached = savedRepoPathsByList.get(repos);
    if (cached) {
        return cached.has(path);
    }
    const savedPaths = new Set<string>();
    for (const repo of repos) {
        savedPaths.add(repo.path);
    }
    savedRepoPathsByList.set(repos, savedPaths);
    return savedPaths.has(path);
}

export async function writeAppState(state: Readonly<AppState>) {
    await writeFileAtomically({
        path: appStatePath,
        contents: JSON.stringify(
            {
                ...state,
                repos: state.repos.map((repo) => {
                    const path = normalizePath(repo.path);
                    if (path === repo.path) {
                        return repo;
                    }
                    return {
                        ...repo,
                        path,
                    };
                }),
            },
            undefined,
            4,
        ),
    });
    appStateRead.pending = undefined;
}

const appStateFile = createQueuedFile({
    description: appStatePath,
    load: loadAppState,
    write: writeAppState,
});

/**
 * Load, modify, and save the state as one queued step. Skips the write when `update` returns
 * `undefined` or when the current state can't be read, so a transient read failure never wipes the
 * repo list.
 */
export const updateAppState = appStateFile.update;

/** Saves a repo, moving an existing entry to the end of the list. */
export async function addSavedRepo(path: string) {
    const savedPath = normalizePath(path);
    let isNew: boolean | undefined;
    await updateAppState(({repos, ...state}) => {
        const otherRepos = repos.filter((repo) => repo.path !== savedPath);
        isNew = otherRepos.length === repos.length;
        return {
            ...state,
            repos: [
                ...otherRepos,
                {
                    path: savedPath,
                },
            ],
        };
    });
    if (isNew == undefined) {
        throw new Error('Could not read app state while saving the repo.');
    }
    return {
        path: savedPath,
        isNew,
    };
}
