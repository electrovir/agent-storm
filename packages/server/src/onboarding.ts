// cspell:words ctype

import {OnboardingStep, type OnboardingStatus, type Settings} from '@agent-storm/common';
import {getEnumValues, omitObjectKeys} from '@augment-vir/common';
import {PortEnvVar} from 'agent-storm';
import {InstanceEnvVar, instanceName, launcherLogPath} from 'agent-storm-util';
import {delimiter, dirname} from 'node:path';
import {assertValidShape, defineShape, optionalShape} from 'object-shape-tester';
import {parseUrl} from 'url-vir';
import {loadAppState, updateAppState, type AppState} from './app-state.js';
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
import {loadSettings} from './settings.js';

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
        isDone({isGitHubConnected}) {
            return isGitHubConnected;
        },
    },
    [OnboardingStep.StartAtLogin]: {
        isAvailable({canStartAtLogin}) {
            return canStartAtLogin;
        },
        isDone({isStartAtLoginEnabled}) {
            return isStartAtLoginEnabled;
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

type OnboardingFacts = Omit<OnboardingStatus, 'pendingSteps'> & {
    appState: AppState;
    /** Settings for a pending notifications step, when readable. */
    settings: Settings | undefined;
};

/** Whether the user changed any notification setting from its default. */
export function hasNotificationEdits(
    settings: Readonly<
        Pick<Settings, 'muteNotifications' | 'notifications' | 'folderNotifications'>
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

/**
 * The setup status, with core's steps before the plugins'. A step found already done is recorded as
 * finished, so undoing it later (such as turning off start at login in Settings) doesn't open setup
 * again.
 */
export async function refreshOnboardingStatus(): Promise<OnboardingStatus> {
    const pluginStepsRead = readPluginOnboardingSteps();
    const isStartAtLoginAvailable = canStartAtLogin();
    const onboardingStateRead = loadAppState().then((appState) => {
        return {
            appState,
            finishedStepIds: new Set(appState.finishedOnboardingSteps),
        };
    });
    const checkedPluginStepsRead = Promise.all([
        onboardingStateRead,
        pluginStepsRead,
    ]).then(
        ([
            {finishedStepIds},
            pluginSteps,
        ]) => {
            return Promise.all(
                pluginSteps
                    .filter((step) => !finishedStepIds.has(step.id))
                    .map(async (step) => {
                        return {
                            id: step.id,
                            isDone: await step.isDone(),
                        };
                    }),
            );
        },
    );
    const [
        {appState, finishedStepIds},
        isGitHubConnected,
        isStartAtLoginEnabled,
        settings,
        checkedPluginSteps,
    ] = await Promise.all([
        onboardingStateRead,
        isGhAvailable(),
        isStartAtLoginAvailable && isLoginItemInstalled(),
        onboardingStateRead.then(({finishedStepIds}) => {
            return finishedStepIds.has(OnboardingStep.Notifications)
                ? undefined
                : loadSettings().catch(() => undefined);
        }),
        checkedPluginStepsRead,
    ]);
    const facts: OnboardingFacts = {
        appState,
        settings,
        isGitHubConnected,
        canStartAtLogin: isStartAtLoginAvailable,
        isStartAtLoginEnabled,
    };
    const checkedSteps = [
        ...getEnumValues(OnboardingStep)
            .filter((id) => !finishedStepIds.has(id) && onboardingStepChecks[id].isAvailable(facts))
            .map((id) => {
                return {
                    id,
                    isDone: onboardingStepChecks[id].isDone(facts),
                };
            }),
        ...checkedPluginSteps,
    ];
    const doneSteps = checkedSteps.filter(({isDone}) => isDone).map(({id}) => id);
    const pendingSteps = checkedSteps.filter(({isDone}) => !isDone).map(({id}) => id);
    if (doneSteps.length) {
        await finishOnboardingSteps(doneSteps);
    }
    return {
        ...omitObjectKeys(facts, [
            'appState',
            'settings',
        ]),
        pendingSteps,
    };
}

export async function finishOnboardingSteps(steps: ReadonlyArray<string>) {
    await updateAppState((state) => {
        const finishedSteps = state.finishedOnboardingSteps ?? [];
        const newSteps = steps.filter((step) => !finishedSteps.includes(step));
        return newSteps.length
            ? {
                  ...state,
                  finishedOnboardingSteps: [
                      ...finishedSteps,
                      ...newSteps,
                  ],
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
