import {OnboardingStep} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {type AppState} from './app-state.js';
import {filterKnownOnboardingSteps, migrateOnboardingState} from './onboarding.js';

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

describe(filterKnownOnboardingSteps.name, () => {
    it('keeps core and running plugin steps and drops everything else', () => {
        assert.deepEquals(
            filterKnownOnboardingSteps({
                steps: [
                    OnboardingStep.GitHub,
                    'plugin:step',
                    'made-up',
                ],
                pluginStepIds: ['plugin:step'],
            }),
            [
                OnboardingStep.GitHub,
                'plugin:step',
            ],
        );
    });
});
