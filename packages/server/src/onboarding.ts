// cspell:words ctype

import {OnboardingStep, type OnboardingStatus} from '@agent-storm/common';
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
};

type OnboardingFacts = Omit<OnboardingStatus, 'pendingSteps'> & {
    appState: AppState;
};

/**
 * The setup status, with core's steps before the plugins'. A step found already done is recorded as
 * finished, so undoing it later (such as turning off start at login in Settings) doesn't open setup
 * again.
 */
export async function refreshOnboardingStatus(): Promise<OnboardingStatus> {
    const pluginSteps = await readPluginOnboardingSteps();
    const [
        appState,
        isGitHubConnected,
        isLoginItemPresent,
    ] = await Promise.all([
        loadAppState(),
        isGhAvailable(),
        isLoginItemInstalled(),
    ]);
    const facts: OnboardingFacts = {
        appState,
        isGitHubConnected,
        canStartAtLogin: canStartAtLogin(),
        isStartAtLoginEnabled: canStartAtLogin() && isLoginItemPresent,
    };
    const checkedSteps = await Promise.all(
        [
            ...getEnumValues(OnboardingStep)
                .filter((step) => onboardingStepChecks[step].isAvailable(facts))
                .map((step) => {
                    return {
                        id: step,
                        isDone() {
                            return onboardingStepChecks[step].isDone(facts);
                        },
                    };
                }),
            ...pluginSteps,
        ]
            .filter((step) => !appState.finishedOnboardingSteps?.includes(step.id))
            .map(async (step) => {
                return {
                    id: step.id,
                    isDone: await step.isDone(),
                };
            }),
    );
    const doneSteps = checkedSteps.filter((step) => step.isDone).map((step) => step.id);
    if (doneSteps.length) {
        await finishOnboardingSteps(doneSteps);
    }
    return {
        ...omitObjectKeys(facts, ['appState']),
        pendingSteps: checkedSteps.filter((step) => !step.isDone).map((step) => step.id),
    };
}

/** Keeps only the ids that name a core step or a step of a running plugin. */
export function filterKnownOnboardingSteps({
    steps,
    pluginStepIds,
}: Readonly<{
    steps: ReadonlyArray<string>;
    pluginStepIds: ReadonlyArray<string>;
}>) {
    return steps.filter((step) => {
        return (
            getEnumValues(OnboardingStep).some((coreStep) => coreStep === step) ||
            pluginStepIds.includes(step)
        );
    });
}

/** Records the given steps as finished and returns the ones that were recognized. */
export async function finishOnboardingSteps(steps: ReadonlyArray<string>) {
    const knownSteps = filterKnownOnboardingSteps({
        steps,
        pluginStepIds: (await readPluginOnboardingSteps()).map((step) => step.id),
    });
    await updateAppState((state) => {
        const finishedSteps = state.finishedOnboardingSteps ?? [];
        const newSteps = knownSteps.filter((step) => !finishedSteps.includes(step));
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
    return knownSteps;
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
