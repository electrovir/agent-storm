// cspell:words ctype

import {OnboardingStep, type OnboardingStatus, type Settings} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {
    ensureError,
    getEnumValues,
    getOrSetFromMap,
    omitObjectKeys,
    type SelectFrom,
} from '@augment-vir/common';
import {PortEnvVar} from 'agent-storm';
import {InstanceEnvVar, instanceName, launcherLogPath} from 'agent-storm-util';
import {delimiter, dirname} from 'node:path';
import {assertValidShape, defineShape, optionalShape} from 'object-shape-tester';
import {parseUrl} from 'url-vir';
import {loadAppStateSnapshot, updateAppState, type AppState} from './app-state.js';
import {releaseLauncherPath} from './file-paths.js';
import {isGhAvailable} from './git.js';
import {
    canInstallLoginItem,
    installLoginItem,
    isLoginItemInstalled,
    removeLoginItem,
} from './launcher/login-item.js';
import {readPluginOnboardingSteps} from './plugin-servers.js';
import {launcherOriginEnvVar, releaseBuild} from './release-build.js';
import {loadSettingsSnapshot} from './settings.js';

/**
 * Only a release the launcher runs has a launcher to start at login. Named instances are for
 * testing beside the everyday one, so they never get a login item.
 */
function canStartAtLogin() {
    return (
        !!releaseBuild &&
        !!process.env[launcherOriginEnvVar] &&
        !instanceName &&
        canInstallLoginItem()
    );
}

/**
 * A login item doesn't get the user's shell environment, so it carries what the app reads. The
 * server's own port is the launcher's private one, so the login item gets the launcher's.
 */
function getLoginItemEnv() {
    const publicPort = parseUrl(process.env[launcherOriginEnvVar] || '').port;
    return [
        'SHELL',
        'LANG',
        'LC_ALL',
        'LC_CTYPE',
        ...getEnumValues(InstanceEnvVar),
    ].reduce<Record<string, string>>(
        (env, key) => {
            const value = process.env[key];
            return value
                ? {
                      ...env,
                      [key]: value,
                  }
                : env;
        },
        {
            PATH: [
                dirname(process.execPath),
                process.env.PATH,
            ]
                .filter(Boolean)
                .join(delimiter),
            ...(publicPort
                ? {
                      [PortEnvVar.Backend]: publicPort,
                  }
                : {}),
        },
    );
}

/**
 * Whether each setup step applies to this install, and whether it's already done without setup.
 * Typed by the step enum, so a new step fails to compile until it has both answers.
 */
const onboardingStepChecks: Readonly<
    Record<
        OnboardingStep,
        Readonly<{
            isAvailable(facts: Readonly<OnboardingFacts>): boolean;
            isDone(facts: Readonly<OnboardingFacts>): boolean;
        }>
    >
> = {
    [OnboardingStep.Folders]: {
        isAvailable() {
            return true;
        },
        isDone({appState}) {
            return !!appState.repos.length;
        },
    },
    [OnboardingStep.GitHub]: {
        isAvailable() {
            return true;
        },
        isDone({status}) {
            return status.isGitHubConnected;
        },
    },
    [OnboardingStep.StartAtLogin]: {
        isAvailable({status}) {
            return status.canStartAtLogin;
        },
        isDone({status}) {
            return status.isStartAtLoginEnabled;
        },
    },
    [OnboardingStep.Notifications]: {
        isAvailable() {
            return true;
        },
        isDone({settings}) {
            return !!settings && hasNotificationEdits(settings);
        },
    },
};

type OnboardingFacts = {
    status: Readonly<Omit<OnboardingStatus, 'pendingSteps'>>;
    appState: Awaited<ReturnType<typeof loadAppStateSnapshot>>;
    /** Settings for a pending notifications step, when readable. */
    settings: Readonly<Settings> | undefined;
};

/** Whether the user changed any notification setting from its default. */
export function hasNotificationEdits(
    settings: Readonly<
        SelectFrom<
            Settings,
            {muteNotifications: true; notifications: true; folderNotifications: true}
        >
    >,
) {
    return (
        !!settings.muteNotifications ||
        !!settings.notifications?.length ||
        !!settings.folderNotifications?.length
    );
}

/**
 * Finishes the notifications step whenever saved settings hold a notification edit, so reverting it
 * before setup next checks doesn't ask about notifications again.
 */
export async function finishEditedNotificationsStep(settings: Readonly<Settings>) {
    if (hasNotificationEdits(settings)) {
        await finishOnboardingSteps([
            OnboardingStep.Notifications,
        ]);
    }
}

type PluginOnboardingSteps = Readonly<Awaited<ReturnType<typeof readPluginOnboardingSteps>>>;

type OnboardingProgress = Readonly<{
    appState: OnboardingFacts['appState'];
    coreStepsToCheck: ReadonlyArray<OnboardingStep>;
    finishedStepIds: ReadonlySet<string>;
    stepsToCheckByList: WeakMap<PluginOnboardingSteps, PluginOnboardingSteps>;
}>;

const coreStepIds = getEnumValues(OnboardingStep);
const onboardingProgressBySnapshot = new WeakMap<OnboardingFacts['appState'], OnboardingProgress>();
const onboardingProgressByStateRead = new WeakMap<
    ReturnType<typeof loadAppStateSnapshot>,
    Readonly<{
        progressRead: Promise<OnboardingProgress>;
        settingsRead: Promise<OnboardingFacts['settings']>;
    }>
>();

function readOnboardingProgress() {
    const stateRead = loadAppStateSnapshot();
    const pending = onboardingProgressByStateRead.get(stateRead);
    if (pending) {
        return pending;
    }
    const progressRead = stateRead.then((appState) => {
        return getOrSetFromMap(onboardingProgressBySnapshot, appState, () => {
            const finishedStepIds = new Set(appState.finishedOnboardingSteps);
            return {
                appState,
                coreStepsToCheck: coreStepIds.filter((id) => !finishedStepIds.has(id)),
                finishedStepIds,
                stepsToCheckByList: new WeakMap(),
            };
        });
    });
    const reads = {
        progressRead,
        settingsRead: progressRead.then(({finishedStepIds}) => {
            return finishedStepIds.has(OnboardingStep.Notifications)
                ? undefined
                : loadSettingsSnapshot().catch(() => undefined);
        }),
    };
    onboardingProgressByStateRead.set(stateRead, reads);
    return reads;
}

function checkPluginOnboardingSteps(
    {finishedStepIds, stepsToCheckByList}: OnboardingProgress,
    pluginSteps: PluginOnboardingSteps,
) {
    if (!pluginSteps.length) {
        return undefined;
    }
    const stepsToCheck = finishedStepIds.size
        ? getOrSetFromMap(stepsToCheckByList, pluginSteps, () => {
              return pluginSteps.filter(({id}) => !finishedStepIds.has(id));
          })
        : pluginSteps;
    if (!stepsToCheck.length) {
        return undefined;
    }
    return Promise.all(
        stepsToCheck.map((step) => {
            try {
                return Promise.resolve(step.isDone());
            } catch (error) {
                return Promise.reject(ensureError(error));
            }
        }),
    ).then((doneFlags) => {
        return {
            stepsToCheck,
            doneFlags,
        };
    });
}

/**
 * The setup status, with core's steps before the plugins'. A step found already done is recorded as
 * finished, so undoing it later (such as turning off start at login in Settings) doesn't open setup
 * again.
 */
export async function refreshOnboardingStatus(): Promise<OnboardingStatus> {
    const pluginStepsRead = readPluginOnboardingSteps();
    const isStartAtLoginAvailable = canStartAtLogin();
    const {progressRead, settingsRead} = readOnboardingProgress();
    const checkedPluginStepsRead = check.isArray(pluginStepsRead)
        ? pluginStepsRead.length
            ? progressRead.then((progress) => checkPluginOnboardingSteps(progress, pluginStepsRead))
            : undefined
        : Promise.all([
              progressRead,
              pluginStepsRead,
          ]).then(
              ([
                  progress,
                  pluginSteps,
              ]) => checkPluginOnboardingSteps(progress, pluginSteps),
          );
    const [
        {appState, coreStepsToCheck},
        isGitHubConnected,
        isStartAtLoginEnabled,
        settings,
        checkedPluginSteps,
    ] = await Promise.all([
        progressRead,
        isGhAvailable(),
        isStartAtLoginAvailable && isLoginItemInstalled(),
        settingsRead,
        checkedPluginStepsRead,
    ]);
    const status: OnboardingStatus = {
        isGitHubConnected,
        canStartAtLogin: isStartAtLoginAvailable,
        isStartAtLoginEnabled,
        pendingSteps: [],
    };
    if (!coreStepsToCheck.length && !checkedPluginSteps) {
        return status;
    }
    const facts: OnboardingFacts = {
        status,
        appState,
        settings,
    };
    /** Each step goes into its list in one pass, instead of filtering all checked steps twice. */
    let doneSteps: OnboardingStatus['pendingSteps'] | undefined;
    coreStepsToCheck.forEach((id) => {
        if (!onboardingStepChecks[id].isAvailable(facts)) {
            return;
        }
        if (onboardingStepChecks[id].isDone(facts)) {
            doneSteps ||= [];
            doneSteps.push(id);
        } else {
            status.pendingSteps.push(id);
        }
    });
    checkedPluginSteps?.stepsToCheck.forEach(({id}, index) => {
        if (checkedPluginSteps.doneFlags[index]) {
            doneSteps ||= [];
            doneSteps.push(id);
        } else {
            status.pendingSteps.push(id);
        }
    });
    if (doneSteps) {
        await finishOnboardingSteps(doneSteps);
    }
    return status;
}

export async function finishOnboardingSteps(steps: ReadonlyArray<string>) {
    if (!steps.length) {
        return;
    }
    await updateAppState((state) => {
        const finishedSteps = state.finishedOnboardingSteps || [];
        const finishedStepIds = new Set(finishedSteps);
        /** One shared set keeps this linear, and also drops a step repeated within `steps`. */
        const updatedSteps = steps.reduce<string[] | undefined>((updated, step) => {
            if (finishedStepIds.has(step)) {
                return updated;
            }
            finishedStepIds.add(step);
            const next = updated || [...finishedSteps];
            next.push(step);
            return next;
        }, undefined);
        return updatedSteps
            ? {
                  ...state,
                  finishedOnboardingSteps: updatedSteps,
              }
            : undefined;
    });
}

/**
 * The steps setup had while one `isOnboardingDone` flag recorded finishing all of it. Setup didn't
 * open on its own for an install with a saved repo either.
 */
const flagOnboardingSteps = [
    OnboardingStep.Folders,
    OnboardingStep.GitHub,
    OnboardingStep.StartAtLogin,
];

const flagOnboardingStateShape = defineShape({
    isOnboardingDone: optionalShape(false, {
        alsoUndefined: true,
    }),
});

/**
 * Replaces the `isOnboardingDone` flag with the steps it covered, for app state saved before steps
 * were tracked one by one. Undefined once it has run.
 */
export function migrateOnboardingState(state: Readonly<AppState>): AppState | undefined {
    if (state.finishedOnboardingSteps) {
        return undefined;
    }
    assertValidShape(state, flagOnboardingStateShape);
    return {
        ...omitObjectKeys(state, ['isOnboardingDone']),
        finishedOnboardingSteps:
            state.isOnboardingDone || state.repos.length ? flagOnboardingSteps : [],
    };
}

export async function setStartAtLogin(isEnabled: boolean) {
    if (!canStartAtLogin()) {
        throw new Error("This Agent Storm can't start at login.");
    }
    if (isEnabled) {
        await installLoginItem({
            nodePath: process.execPath,
            launcherPath: releaseLauncherPath,
            logPath: launcherLogPath,
            env: getLoginItemEnv(),
        });
    } else {
        await removeLoginItem();
    }
}
