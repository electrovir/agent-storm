import {
    folderInfoShape,
    GitHubPollingDisableReason,
    settingsShape,
    WatchModeStatus,
} from '@agent-storm/common';
import {type PluginServerHost} from '@agent-storm/core/server';
import {assert, assertWrap, waitUntil} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {convertDuration} from 'date-vir';
import {execFile} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mock} from 'node:test';
import {promisify} from 'node:util';

const dataDir = mkdtempSync(join(tmpdir(), 'agent-storm-watch-test-'));
process.env.AGENT_STORM_DATA_DIR = dataDir;
process.once('exit', () => {
    rmSync(dataDir, {
        recursive: true,
        force: true,
    });
});
const {saveFolderTrust, setGhCallLogger} = await import('agent-storm-util');
const {setReviewHost} = await import('./review-host.js');
const {testReviewHost} = await import('./review-host.mock.js');
const {createLocalStateKey, getWatchModeInfo, setWatchMode, startWatchMode} = await import(
    './watch-mode.js'
);

const exec = promisify(execFile);

describe(setWatchMode.name, () => {
    it('pauses after a GitHub poll gets no response and resumes after the pause', async () => {
        const {PATH: previousPath} = process.env;
        const exitCodes: number[] = [];
        const folder = join(dataDir, 'checkout');
        await exec('git', [
            'init',
            '--quiet',
            folder,
        ]);
        await saveFolderTrust({
            folder,
            isTrusted: true,
        });
        const listenToFolderPrChanges = mock.fn<PluginServerHost['listenToFolderPrChanges']>(
            () => () => undefined,
        );
        const pause = {
            resumeAtMs: 0,
        };
        const clock = {
            advanceBy: {
                milliseconds: 0,
            },
        };
        const realNow = Date.now;
        const clockMock = mock.method(Date, 'now', () => realNow() + clock.advanceBy.milliseconds);
        setReviewHost({
            ...testReviewHost,
            loadSettings() {
                return Promise.resolve(settingsShape.default);
            },
            listenToFolderPrChanges,
            listenToNewFolderPrs() {
                return () => undefined;
            },
            readGitHubPause() {
                return Date.now() < pause.resumeAtMs
                    ? {
                          reason: GitHubPollingDisableReason.Unavailable,
                          resumeAtMs: pause.resumeAtMs,
                      }
                    : undefined;
            },
            pauseGitHubForUnavailable() {
                pause.resumeAtMs =
                    Date.now() +
                    convertDuration(
                        {
                            minutes: 1,
                        },
                        {
                            milliseconds: true,
                        },
                    ).milliseconds;
            },
            isFolderBusyInPlugins() {
                return Promise.resolve(false);
            },
            getCurrentBranch() {
                return Promise.resolve('feature');
            },
            getRepoSlug() {
                return Promise.resolve({
                    owner: 'test-owner',
                    name: 'test-repo',
                });
            },
        });
        const stop = await startWatchMode({
            listFolderPrStatuses() {
                return [];
            },
        });
        try {
            await writeFile(join(dataDir, 'gh'), '#!/bin/sh\nexit 1\n', {
                mode: 0o700,
            });
            process.env.PATH = dataDir;
            setGhCallLogger({
                isEnabled() {
                    return true;
                },
                log({exitCode}) {
                    exitCodes.push(exitCode);
                },
            });
            await setWatchMode({
                folder,
                isEnabled: true,
            });
            await waitUntil.isTrue(
                () => getWatchModeInfo(folder).status === WatchModeStatus.Paused,
                {
                    timeout: {
                        seconds: 2,
                    },
                },
            );
            assert.deepEquals(exitCodes, [
                1,
            ]);

            const changeListener = assertWrap.isDefined(listenToFolderPrChanges.mock.calls[0])
                .arguments[0];
            const folderInfo = {
                ...folderInfoShape.default,
                path: folder,
            };
            changeListener(folderInfo);
            await waitUntil.isTrue(() => {
                return getWatchModeInfo(folder).message.startsWith('Paused until');
            });
            assert.deepEquals(exitCodes, [
                1,
            ]);

            await writeFile(
                join(dataDir, 'gh'),
                `#!/bin/sh\nprintf '%s\\n' '{"data":{"repository":null,"viewer":{"login":"test-user"}}}'\n`,
                {
                    mode: 0o700,
                },
            );
            clock.advanceBy = {
                milliseconds: pause.resumeAtMs - realNow(),
            };
            changeListener(folderInfo);
            await waitUntil.isTrue(() => {
                return (
                    getWatchModeInfo(folder).message ===
                    'Waiting for this branch to have an open PR.'
                );
            });
            assert.deepEquals(
                exitCodes,
                [
                    1,
                    0,
                    0,
                ],
            );
        } finally {
            stop();
            clockMock.mock.restore();
            setGhCallLogger(undefined);
            setReviewHost(undefined);
            if (previousPath == undefined) {
                delete process.env.PATH;
            } else {
                process.env.PATH = previousPath;
            }
        }
    });
});

describe(createLocalStateKey.name, () => {
    it('detects changed staged content when the working file still matches HEAD', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'watch-local-state-'));
        const file = 'example.txt';
        const filePath = join(folder, file);
        const original = 'Original\n';
        async function keyForStagedContents(contents: string) {
            await writeFile(filePath, contents);
            await exec('git', [
                '-C',
                folder,
                'add',
                '--',
                file,
            ]);
            await writeFile(filePath, original);
            return await createLocalStateKey(folder);
        }
        try {
            await exec('git', [
                'init',
                '--quiet',
                folder,
            ]);
            await writeFile(filePath, original);
            await exec('git', [
                '-C',
                folder,
                'add',
                '--',
                file,
            ]);
            await exec('git', [
                '-C',
                folder,
                '-c',
                'user.name=Test',
                '-c',
                'user.email=test@example.com',
                'commit',
                '--quiet',
                '-m',
                'Initial',
            ]);

            assert.notStrictEquals(
                await keyForStagedContents('First edit\n'),
                await keyForStagedContents('Other edit\n'),
            );
        } finally {
            await rm(folder, {
                recursive: true,
                force: true,
            });
        }
    });

    it('detects content edits in an existing untracked file', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'watch-untracked-state-'));
        try {
            await exec('git', [
                'init',
                '--quiet',
                folder,
            ]);
            const path = join(folder, 'untracked notes.txt');
            await writeFile(path, 'First edit\n');
            const firstKey = await createLocalStateKey(folder);
            await writeFile(path, 'Other edit\n');
            assert.notStrictEquals(await createLocalStateKey(folder), firstKey);
            await writeFile(path, 'First edit\n');
            assert.strictEquals(await createLocalStateKey(folder), firstKey);
        } finally {
            await rm(folder, {
                recursive: true,
                force: true,
            });
        }
    });
});
