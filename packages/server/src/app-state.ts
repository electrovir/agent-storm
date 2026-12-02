import {
    decidedFolderSettingsShape,
    GitHubPollingDisableReason,
    notificationShape,
    pluginDecisionRecordShape,
    pushSubscriptionShape,
    savedRepoShape,
} from '@agent-storm/common';
import {readFileIfExists} from '@augment-vir/node';
import {normalizePath, writeFileAtomically} from 'agent-storm-util';
import {
    defineShape,
    enumShape,
    nullableShape,
    optionalShape,
    parseJsonWithShape,
    pickShape,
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
    pushSubscriptions: optionalShape([pushSubscriptionShape], {
        alsoUndefined: true,
    }),
    /** Persistent toasts no window has dismissed yet, shown again in each window that connects. */
    notifications: optionalShape([notificationShape], {
        alsoUndefined: true,
    }),
});

export type AppState = typeof appStateShape.runtimeType;

/** A missing file is the default state. A malformed one throws rather than being replaced. */
export async function loadAppState(): Promise<AppState> {
    const contents = await readFileIfExists(appStatePath);
    /** The shape hands out one shared default object, so its array isn't given to callers. */
    return contents == undefined
        ? {
              repos: [],
              githubPollingAutoDisable: null,
              finishedOnboardingSteps: [],
          }
        : parseJsonWithShape(contents, appStateShape);
}

export async function writeAppState(state: Readonly<AppState>) {
    await writeFileAtomically({
        path: appStatePath,
        contents: JSON.stringify(
            {
                ...state,
                repos: state.repos.map((repo) => {
                    return {
                        ...repo,
                        path: normalizePath(repo.path),
                    };
                }),
            },
            undefined,
            4,
        ),
    });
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
