import {OnboardingStep} from '@agent-storm/common';
import {assert, assertWrap} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdtempSync, rmSync} from 'node:fs';
import {writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {type AppState} from './app-state.js';

const dataDir = mkdtempSync(join(tmpdir(), 'agent-storm-app-state-'));
process.env.AGENT_STORM_DATA_DIR = dataDir;
process.once('exit', () => {
    rmSync(dataDir, {
        recursive: true,
        force: true,
    });
});

const {addSavedRepo, hasSavedRepoPath, loadAppState, loadAppStateSnapshot, writeAppState} =
    await import('./app-state.js');
const {appStatePath} = await import('./file-paths.js');

describe(loadAppState.name, () => {
    it('reuses unchanged snapshots and keeps editable loads independent', async () => {
        const saved: AppState = {
            repos: [
                {
                    path: join(dataDir, 'checkout'),
                },
            ],
            githubPollingAutoDisable: null,
            finishedOnboardingSteps: [
                OnboardingStep.Folders,
            ],
        };
        await writeAppState(saved);
        const changedPath = join(dataDir, 'other-checkout');
        const sharedSnapshot = loadAppStateSnapshot();
        assert.strictEquals(loadAppStateSnapshot(), sharedSnapshot);
        const [
            edited,
            unchanged,
            snapshot,
        ] = await Promise.all([
            loadAppState().then((state) => {
                assertWrap.isDefined(state.repos[0]).path = changedPath;
                state.finishedOnboardingSteps?.push(OnboardingStep.GitHub);
                return state;
            }),
            loadAppState(),
            sharedSnapshot,
        ]);

        assert.strictEquals(edited.repos[0]?.path, changedPath);
        assert.deepEquals(unchanged, saved);
        assert.deepEquals(snapshot, saved);
        assert.strictEquals(await loadAppStateSnapshot(), snapshot);

        await writeFile(appStatePath, JSON.stringify(edited));
        assert.deepEquals(await loadAppStateSnapshot(), edited);
    });
});

describe(hasSavedRepoPath.name, () => {
    it('checks membership against externally replaced repo paths', async () => {
        const originalPath = join(dataDir, 'original');
        const replacementPath = join(dataDir, 'replacement');
        const saved: AppState = {
            repos: [
                {
                    path: originalPath,
                },
            ],
            githubPollingAutoDisable: null,
        };
        await writeAppState(saved);
        assert.isTrue(await hasSavedRepoPath(originalPath));
        await writeFile(
            appStatePath,
            JSON.stringify({
                ...saved,
                repos: [
                    {
                        path: replacementPath,
                    },
                ],
            }),
        );
        assert.deepEquals(
            await Promise.all([
                hasSavedRepoPath(originalPath),
                hasSavedRepoPath(replacementPath),
            ]),
            [
                false,
                true,
            ],
        );
    });
});

describe(addSavedRepo.name, () => {
    it('reports only one new repo for concurrent additions of the same normalized path', async () => {
        await writeAppState({
            repos: [],
            githubPollingAutoDisable: null,
        });
        const path = join(dataDir, 'concurrent');
        const added = await Promise.all([
            addSavedRepo(path),
            addSavedRepo(`${path}/.`),
        ]);
        assert.deepEquals(added, [
            {
                path,
                isNew: true,
            },
            {
                path,
                isNew: false,
            },
        ]);
        assert.deepEquals((await loadAppStateSnapshot()).repos, [
            {
                path,
            },
        ]);
    });
});
