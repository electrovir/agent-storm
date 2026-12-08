import {NotificationDelivery, OnboardingStep} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {type AppState} from './app-state.js';

const dataDir = mkdtempSync(join(tmpdir(), 'agent-storm-onboarding-'));
process.env.AGENT_STORM_DATA_DIR = dataDir;
process.once('exit', () => {
    rmSync(dataDir, {
        recursive: true,
        force: true,
    });
});

const {loadAppState, writeAppState} = await import('./app-state.js');
const {finishOnboardingSteps, hasNotificationEdits, migrateOnboardingState} = await import(
    './onboarding.js'
);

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

describe(finishOnboardingSteps.name, () => {
    it('appends each newly completed step once in request order', async () => {
        await writeAppState(
            createState({
                finishedOnboardingSteps: [
                    OnboardingStep.Folders,
                ],
            }),
        );
        await finishOnboardingSteps([
            OnboardingStep.Notifications,
            OnboardingStep.Folders,
            OnboardingStep.GitHub,
            OnboardingStep.Notifications,
        ]);
        assert.deepEquals((await loadAppState()).finishedOnboardingSteps, [
            OnboardingStep.Folders,
            OnboardingStep.Notifications,
            OnboardingStep.GitHub,
        ]);
    });
});
