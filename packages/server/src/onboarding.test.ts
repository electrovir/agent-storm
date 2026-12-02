import {NotificationDelivery, OnboardingStep} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {type AppState} from './app-state.js';
import {hasNotificationEdits, migrateOnboardingState} from './onboarding.js';

const flagOnboardingSteps = [
    OnboardingStep.Folders,
    OnboardingStep.GitHub,
    OnboardingStep.StartAtLogin,
];

function createState(state: Readonly<Partial<AppState> & {isOnboardingDone?: boolean}>) {
    return {
        repos: [],
        githubPollingAutoDisable: null,
        ...state,
    } satisfies AppState;
}

describe(migrateOnboardingState.name, () => {
    it('finishes the flag-era steps when setup was done, and drops the flag', () => {
        assert.deepEquals(
            migrateOnboardingState(
                createState({
                    isOnboardingDone: true,
                }),
            ),
            createState({
                finishedOnboardingSteps: flagOnboardingSteps,
            }),
        );
    });
    it('finishes the flag-era steps for an install with a saved repo', () => {
        assert.deepEquals(
            migrateOnboardingState(
                createState({
                    repos: [
                        {
                            path: '/repos/example',
                        },
                    ],
                }),
            )?.finishedOnboardingSteps,
            flagOnboardingSteps,
        );
    });
    it('leaves every step pending for an install that never finished setup', () => {
        assert.deepEquals(migrateOnboardingState(createState({}))?.finishedOnboardingSteps, []);
    });
    it('does nothing once steps are tracked', () => {
        assert.isUndefined(
            migrateOnboardingState(
                createState({
                    finishedOnboardingSteps: [],
                }),
            ),
        );
    });
});

describe(hasNotificationEdits.name, () => {
    it('is false for the defaults', () => {
        assert.isFalse(
            hasNotificationEdits({
                muteNotifications: false,
                notifications: [],
                folderNotifications: [],
            }),
        );
    });
    it('is true for a folder override', () => {
        assert.isTrue(
            hasNotificationEdits({
                folderNotifications: [
                    {
                        folder: '/repos/example',
                        typeId: 'example-type',
                        delivery: NotificationDelivery.Push,
                        isEnabled: true,
                    },
                ],
            }),
        );
    });
});
