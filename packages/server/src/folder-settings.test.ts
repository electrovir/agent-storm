import {FolderSettingsApproval, FolderSettingsDecision, ForgeType} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {awaitedBlockingMap, type PartialWithUndefined} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {type AnyDuration} from 'date-vir';
import {createHash} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import os, {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mock} from 'node:test';

/**
 * App state and the PR review folder live in the data folder, which is read when the modules load,
 * so it's pointed at a temp folder before they're imported.
 */
const dataDir = mkdtempSync(join(tmpdir(), 'agent-storm-data-'));
process.env.AGENT_STORM_DATA_DIR = dataDir;
process.once('exit', () => {
    rmSync(dataDir, {
        recursive: true,
        force: true,
    });
});
const {
    gitTimeout,
    manualReviewSkillDir,
    manualReviewStatePath,
    readFolderTrustLists,
    runCommand,
    saveFolderTrust,
    saveReviewTrust,
    startPerfTrace,
} = await import('agent-storm-util');
await saveFolderTrust({
    folder: dataDir,
    isTrusted: true,
});
const {loadAppState, writeAppState} = await import('./app-state.js');
const {
    forgetFolderSettings,
    loadFolderSettings,
    readFolderSettingsFiles,
    readFoldersWithSettingsApproval,
    saveFolderSettingsApproval,
} = await import('./folder-settings.js');

async function readSettingsFile({
    fileName,
    contents,
    isApproved,
    approvedPath,
    approvedContents,
    isDenied,
    origin,
    decisionRemoteUrl,
}: Readonly<{
    fileName: string;
    contents: string;
}> &
    PartialWithUndefined<{
        isApproved: boolean;
        /** Where the approved copy of `contents` was. Defaults to the file being read. */
        approvedPath: string;
        /** The text the user approved. Defaults to `contents`. */
        approvedContents: string;
        isDenied: boolean;
        /** Makes the folder a Git repo with this `origin`. */
        origin: string;
        /** The normalized `origin` the decision was made in. */
        decisionRemoteUrl: string;
    }>) {
    const folder = await mkdtemp(join(dataDir, 'folder-settings-'));
    try {
        await mkdir(join(folder, '.agent-storm'));
        if (origin) {
            await runCommand(
                'git',
                [
                    'init',
                    '--quiet',
                ],
                {
                    cwd: folder,
                    timeout: gitTimeout,
                },
            );
            await runCommand(
                'git',
                [
                    'remote',
                    'add',
                    'origin',
                    origin,
                ],
                {
                    cwd: folder,
                    timeout: gitTimeout,
                },
            );
        }
        await writeFile(
            join(folder, 'package.json'),
            JSON.stringify({
                type: 'module',
            }),
        );
        const path = join(folder, '.agent-storm', fileName);
        await writeFile(path, contents);
        const contentHash = createHash('sha256').update(contents).digest('hex');
        const files = await readFolderSettingsFiles({
            folder,
            decisions: {
                approvals: isApproved
                    ? [
                          {
                              path: approvedPath || path,
                              contentHash: approvedContents
                                  ? createHash('sha256').update(approvedContents).digest('hex')
                                  : contentHash,
                              remoteUrl: decisionRemoteUrl,
                          },
                      ]
                    : [],
                denials: isDenied
                    ? [
                          {
                              path,
                              contentHash,
                              remoteUrl: decisionRemoteUrl,
                          },
                      ]
                    : [],
            },
        });
        return files.map((file) => {
            return {
                folderSettings: file.folderSettings,
                approval: file.approval,
                hasProblem: !!file.problem,
            };
        });
    } finally {
        await rm(folder, {
            recursive: true,
            force: true,
        });
    }
}

const dataFields = {
    forges: {
        [ForgeType.Github]: {
            trustedBotLogins: [
                'repo-bot',
            ],
        },
    },
};

const commandFields = {
    postWorktreeCmd: 'npm ci',
    review: {
        initCmd: 'npm ci',
    },
};

const otherCopyPath = join(tmpdir(), 'other-worktree', '.agent-storm', 'agent-storm.config.json');

describe(readFolderSettingsFiles.name, () => {
    it('reads data fields without a problem', async () => {
        assert.deepEquals(
            await readSettingsFile({
                fileName: 'agent-storm.config.json',
                contents: JSON.stringify(dataFields),
            }),
            [
                {
                    folderSettings: dataFields,
                    approval: FolderSettingsApproval.NotNeeded,
                    hasProblem: false,
                },
            ],
        );
    });
    it('reads bots beside folder settings', async () => {
        const config = {
            ...dataFields,
            bots: {
                hello: '../hello.bot.ts',
            },
        };
        assert.deepEquals(
            await readSettingsFile({
                fileName: 'agent-storm.config.json',
                contents: JSON.stringify(config),
            }),
            [
                {
                    folderSettings: config,
                    approval: FolderSettingsApproval.NotNeeded,
                    hasProblem: false,
                },
            ],
        );
    });
    it('holds back fields that run commands', async () => {
        assert.deepEquals(
            await readSettingsFile({
                fileName: 'agent-storm.config.json',
                contents: JSON.stringify({
                    ...dataFields,
                    ...commandFields,
                }),
            }),
            [
                {
                    folderSettings: dataFields,
                    approval: FolderSettingsApproval.NeedsApproval,
                    hasProblem: true,
                },
            ],
        );
    });
    it('applies fields that run commands once approved', async () => {
        assert.deepEquals(
            await readSettingsFile({
                fileName: 'agent-storm.config.json',
                contents: JSON.stringify({
                    ...dataFields,
                    ...commandFields,
                }),
                isApproved: true,
            }),
            [
                {
                    folderSettings: {
                        ...dataFields,
                        ...commandFields,
                    },
                    approval: FolderSettingsApproval.Approved,
                    hasProblem: false,
                },
            ],
        );
    });
    it('applies a file whose text was approved in another copy of its repo', async () => {
        assert.deepEquals(
            await readSettingsFile({
                fileName: 'agent-storm.config.json',
                contents: JSON.stringify({
                    ...dataFields,
                    ...commandFields,
                }),
                isApproved: true,
                approvedPath: otherCopyPath,
                origin: 'git@github.com:Owner/repo.git',
                decisionRemoteUrl: 'github.com/owner/repo',
            }),
            [
                {
                    folderSettings: {
                        ...dataFields,
                        ...commandFields,
                    },
                    approval: FolderSettingsApproval.Approved,
                    hasProblem: false,
                },
            ],
        );
    });
    it('applies a version of the file other than the one approved', async () => {
        assert.deepEquals(
            await readSettingsFile({
                fileName: 'agent-storm.config.json',
                contents: JSON.stringify({
                    ...dataFields,
                    ...commandFields,
                }),
                isApproved: true,
                approvedContents: JSON.stringify(commandFields),
            }),
            [
                {
                    folderSettings: {
                        ...dataFields,
                        ...commandFields,
                    },
                    approval: FolderSettingsApproval.Approved,
                    hasProblem: false,
                },
            ],
        );
    });
    it('keeps matching an approval saved before approvals recorded a repo', async () => {
        assert.deepEquals(
            await readSettingsFile({
                fileName: 'agent-storm.config.json',
                contents: JSON.stringify({
                    ...dataFields,
                    ...commandFields,
                }),
                isApproved: true,
                origin: 'git@github.com:Owner/repo.git',
            }),
            [
                {
                    folderSettings: {
                        ...dataFields,
                        ...commandFields,
                    },
                    approval: FolderSettingsApproval.Approved,
                    hasProblem: false,
                },
            ],
        );
    });
    it('holds back a file whose text was approved in another repo', async () => {
        assert.deepEquals(
            await readSettingsFile({
                fileName: 'agent-storm.config.json',
                contents: JSON.stringify({
                    ...dataFields,
                    ...commandFields,
                }),
                isApproved: true,
                approvedPath: otherCopyPath,
                origin: 'https://github.com/owner/repo.git',
                decisionRemoteUrl: 'github.com/owner/other-repo',
            }),
            [
                {
                    folderSettings: dataFields,
                    approval: FolderSettingsApproval.NeedsApproval,
                    hasProblem: true,
                },
            ],
        );
    });
    it('skips TS settings files', async () => {
        assert.deepEquals(
            await readSettingsFile({
                fileName: 'agent-storm.config.ts',
                contents: 'export default {};',
            }),
            [
                {
                    folderSettings: undefined,
                    approval: FolderSettingsApproval.NeedsApproval,
                    hasProblem: true,
                },
            ],
        );
    });
    it('keeps a denied TS settings file skipped', async () => {
        assert.deepEquals(
            await readSettingsFile({
                fileName: 'agent-storm.config.ts',
                contents: `export default ${JSON.stringify(dataFields)};`,
                isDenied: true,
            }),
            [
                {
                    folderSettings: undefined,
                    approval: FolderSettingsApproval.Denied,
                    hasProblem: true,
                },
            ],
        );
    });
    it('runs an approved TS settings file', async () => {
        assert.deepEquals(
            await readSettingsFile({
                fileName: 'agent-storm.config.ts',
                contents: `export default ${JSON.stringify(dataFields)};`,
                isApproved: true,
            }),
            [
                {
                    folderSettings: dataFields,
                    approval: FolderSettingsApproval.Approved,
                    hasProblem: false,
                },
            ],
        );
    });
    it('runs an approved TS settings file again only once its text changes', async () => {
        const folder = await mkdtemp(join(dataDir, 'folder-settings-'));
        try {
            await mkdir(join(folder, '.agent-storm'));
            await writeFile(
                join(folder, 'package.json'),
                JSON.stringify({
                    type: 'module',
                }),
            );
            const path = join(folder, '.agent-storm', 'agent-storm.config.ts');
            const reviewSkills = await awaitedBlockingMap(
                [
                    'first',
                    'first',
                    'second',
                ],
                async (version) => {
                    const contents = `/** ${version} */ export default {reviewSkill: String(Math.random())};`;
                    await writeFile(path, contents);
                    const files = await readFolderSettingsFiles({
                        folder,
                        decisions: {
                            approvals: [
                                {
                                    path,
                                    contentHash: createHash('sha256')
                                        .update(contents)
                                        .digest('hex'),
                                },
                            ],
                            denials: [],
                        },
                    });
                    return files.map((file) => file.folderSettings?.reviewSkill);
                },
            );
            assert.deepEquals(reviewSkills[0], reviewSkills[1]);
            assert.notDeepEquals(reviewSkills[1], reviewSkills[2]);
        } finally {
            await rm(folder, {
                recursive: true,
                force: true,
            });
        }
    });
    it('skips an invalid file', async () => {
        assert.deepEquals(
            await readSettingsFile({
                fileName: 'agent-storm.config.json',
                contents: JSON.stringify({
                    forges: 5,
                }),
            }),
            [
                {
                    folderSettings: undefined,
                    approval: FolderSettingsApproval.NotNeeded,
                    hasProblem: true,
                },
            ],
        );
    });
    it("gives a PR review copy its repo's approved settings, not its own files", async () => {
        const folder = join(manualReviewSkillDir, 'owner', 'repo', '1');
        await mkdir(join(folder, '.agent-storm'), {
            recursive: true,
        });
        await writeFile(
            manualReviewStatePath,
            JSON.stringify({
                'owner/repo': {
                    feature: {
                        prNumber: 1,
                        author: 'someone',
                    },
                },
            }),
        );
        await saveReviewTrust({
            kind: 'repo',
            name: 'owner/repo',
        });
        await saveReviewTrust({
            kind: 'author',
            name: 'someone',
        });
        await writeFile(
            join(folder, '.agent-storm', 'agent-storm.config.json'),
            JSON.stringify({
                reviewSkill: 'from-the-pr',
            }),
        );
        await runCommand(
            'git',
            [
                'init',
                '--quiet',
            ],
            {
                cwd: folder,
                timeout: gitTimeout,
            },
        );
        await runCommand(
            'git',
            [
                'remote',
                'add',
                'origin',
                'https://github.com/owner/repo.git',
            ],
            {
                cwd: folder,
                timeout: gitTimeout,
            },
        );
        function readCopy(remoteUrl: string) {
            return readFolderSettingsFiles({
                folder,
                decisions: {
                    approvals: [
                        {
                            path: '/elsewhere/.agent-storm/agent-storm.config.json',
                            contentHash: 'approved-hash',
                            remoteUrl,
                            folderSettings: {
                                reviewSkill: 'approved',
                            },
                        },
                    ],
                    denials: [],
                },
            });
        }
        assert.deepEquals(
            (await readCopy('github.com/owner/repo')).map((file) => {
                return {
                    folderSettings: file.folderSettings,
                    approval: file.approval,
                };
            }),
            [
                {
                    folderSettings: {
                        reviewSkill: 'approved',
                    },
                    approval: FolderSettingsApproval.Approved,
                },
            ],
        );
        assert.deepEquals(await readCopy('github.com/owner/other'), []);
    });
});

describe(readFoldersWithSettingsApproval.name, () => {
    it('uses one origin lookup when saving approved settings for a repo without an origin', async () => {
        const folder = await mkdtemp(join(dataDir, 'settings-no-origin-'));
        const state = await loadAppState();
        const settingsDir = join(folder, '.agent-storm');
        const path = join(settingsDir, 'agent-storm.config.json');
        const contents = JSON.stringify(commandFields);
        const contentHash = createHash('sha256').update(contents).digest('hex');
        try {
            await runCommand(
                'git',
                [
                    'init',
                    '--quiet',
                ],
                {
                    cwd: folder,
                    timeout: gitTimeout,
                },
            );
            await mkdir(settingsDir);
            await writeFile(path, contents);
            await writeAppState({
                ...state,
                approvedFolderSettings: [
                    {
                        path,
                        contentHash,
                    },
                    {
                        path: otherCopyPath,
                        contentHash,
                        remoteUrl: 'github.com/example/project',
                        folderSettings: commandFields,
                    },
                ],
            });

            await startPerfTrace(async ({spans}) => {
                const loaded = await readFoldersWithSettingsApproval([
                    {
                        path: folder,
                    },
                ]);
                assert.deepEquals(loaded.unapprovedSettingsByIndex, [false]);
                assert.isLengthExactly(
                    spans.filter(({name}) => name === 'git remote get-url'),
                    1,
                );
            });
            assert.deepEquals(
                (await loadAppState()).approvedFolderSettings?.find(
                    (approval) => approval.path === path,
                ),
                {
                    path,
                    contentHash,
                    folderSettings: commandFields,
                },
            );
        } finally {
            await writeAppState(state);
            await rm(folder, {
                recursive: true,
                force: true,
            });
        }
    });

    it('uses the same origin read to check and save approval for a second checkout', async () => {
        const folder = await mkdtemp(join(dataDir, 'settings-clone-'));
        const state = await loadAppState();
        const contents = JSON.stringify(commandFields);
        const approval = {
            path: otherCopyPath,
            contentHash: createHash('sha256').update(contents).digest('hex'),
            remoteUrl: 'github.com/example/project',
            folderSettings: commandFields,
        };
        try {
            await runCommand(
                'git',
                [
                    'init',
                    '--quiet',
                ],
                {
                    cwd: folder,
                    timeout: gitTimeout,
                },
            );
            await runCommand(
                'git',
                [
                    'config',
                    'remote.origin.url',
                    `https://${approval.remoteUrl}.git`,
                ],
                {
                    cwd: folder,
                    timeout: gitTimeout,
                },
            );
            const settingsDir = join(folder, '.agent-storm');
            await mkdir(settingsDir);
            await writeFile(join(settingsDir, 'agent-storm.config.json'), contents);
            await writeAppState({
                ...state,
                approvedFolderSettings: [
                    approval,
                ],
            });

            await startPerfTrace(async ({spans}) => {
                const {unapprovedSettingsByIndex} = await readFoldersWithSettingsApproval([
                    {
                        path: folder,
                    },
                ]);
                assert.deepEquals(
                    {
                        unapprovedSettingsByIndex,
                        settings: await loadFolderSettings(folder),
                    },
                    {
                        unapprovedSettingsByIndex: [false],
                        settings: [commandFields],
                    },
                );
                assert.isLengthExactly(
                    spans.filter(({name}) => name === 'git remote get-url'),
                    1,
                );
            });
            assert.deepEquals((await loadAppState()).approvedFolderSettings, [approval]);
        } finally {
            await writeAppState(state);
            await rm(folder, {
                recursive: true,
                force: true,
            });
        }
    });

    it('expires cached approval flags by elapsed time across a wall clock rollback', async () => {
        const folder = await mkdtemp(join(dataDir, 'settings-expiry-'));
        const settingsDir = join(folder, '.agent-storm');
        const cacheLifetime = {
            milliseconds: 30_000,
        } as const satisfies AnyDuration;
        const folders = [
            {
                path: folder,
            },
        ];
        let elapsed = performance.now();
        let wallTime = Date.now();
        const monotonicClock = mock.method(performance, 'now', () => elapsed);
        const wallClock = mock.method(Date, 'now', () => wallTime);
        try {
            const initial = await readFoldersWithSettingsApproval(folders);
            await mkdir(settingsDir);
            await writeFile(
                join(settingsDir, 'agent-storm.config.json'),
                JSON.stringify(commandFields),
            );

            wallTime -= cacheLifetime.milliseconds;
            elapsed += cacheLifetime.milliseconds - 1;
            const beforeExpiry = await readFoldersWithSettingsApproval(folders);
            elapsed++;
            const atExpiry = await readFoldersWithSettingsApproval(folders);

            assert.deepEquals(
                [
                    initial.unapprovedSettingsByIndex,
                    beforeExpiry.unapprovedSettingsByIndex,
                    atExpiry.unapprovedSettingsByIndex,
                ],
                [
                    [false],
                    [false],
                    [true],
                ],
            );
        } finally {
            monotonicClock.mock.restore();
            wallClock.mock.restore();
            await rm(folder, {
                recursive: true,
                force: true,
            });
        }
    });

    it('finds checkout settings when the home directory contains conflicting settings files', async () => {
        const home = await mkdtemp(join(dataDir, 'settings-home-'));
        const mockedHome = mock.method(os, 'homedir', () => home);
        syncBuiltinESMExports();
        try {
            const folder = join(home, 'checkout');
            const homeSettingsDir = join(home, '.agent-storm');
            const settingsDir = join(folder, '.agent-storm');
            await Promise.all(
                [
                    homeSettingsDir,
                    settingsDir,
                ].map((directory) => {
                    return mkdir(directory, {
                        recursive: true,
                    });
                }),
            );
            const settingsPath = join(settingsDir, 'agent-storm.config.ts');
            await Promise.all([
                writeFile(join(homeSettingsDir, 'agent-storm.config.ts'), 'export default {};'),
                writeFile(join(homeSettingsDir, 'agent-storm.config.json'), '{}'),
                writeFile(settingsPath, 'export default {};'),
            ]);
            const files = await readFolderSettingsFiles({
                folder,
            });
            const {unapprovedSettingsByIndex} = await readFoldersWithSettingsApproval([
                {
                    path: folder,
                },
            ]);
            assert.deepEquals(
                {
                    paths: files.map(({path}) => path),
                    hasUnapprovedSettings: unapprovedSettingsByIndex[0],
                },
                {
                    paths: [
                        settingsPath,
                    ],
                    hasUnapprovedSettings: true,
                },
            );
        } finally {
            mockedHome.mock.restore();
            syncBuiltinESMExports();
            await rm(home, {
                recursive: true,
                force: true,
            });
        }
    });

    it('flags folders whose own or inherited settings file needs approval', async () => {
        const parent = await mkdtemp(join(dataDir, 'approval-'));
        const reviewCopy = join(manualReviewSkillDir, 'owner', 'repo', '2');
        try {
            const nested = join(parent, 'nested');
            const unrelated = await mkdtemp(join(dataDir, 'approval-'));
            await Promise.all(
                [
                    nested,
                    join(parent, '.agent-storm'),
                    join(reviewCopy, '.agent-storm'),
                ].map((directory) => {
                    return mkdir(directory, {
                        recursive: true,
                    });
                }),
            );
            await Promise.all(
                [
                    parent,
                    reviewCopy,
                ].map((directory) => {
                    return writeFile(
                        join(directory, '.agent-storm', 'agent-storm.config.ts'),
                        'export default {};',
                    );
                }),
            );
            const folders = [
                parent,
                nested,
                unrelated,
                reviewCopy,
                parent,
            ].map((path) => {
                return {
                    path,
                };
            });
            try {
                await readFoldersWithSettingsApproval([
                    {
                        path: unrelated,
                    },
                ]);
                const trustLists = await readFolderTrustLists();
                const readPollTrust = mock.fn(() => Promise.resolve(trustLists));
                const pending = await readFoldersWithSettingsApproval(folders, readPollTrust);
                const cached = await readFoldersWithSettingsApproval(folders, readPollTrust);
                assert.strictEquals(readPollTrust.mock.callCount(), 1);
                assert.strictEquals(pending.folders, folders);
                assert.strictEquals(cached.folders, folders);
                assert.deepEquals(pending.unapprovedSettingsByIndex, [
                    true,
                    true,
                    false,
                    false,
                    true,
                ]);
                assert.deepEquals(
                    cached.unapprovedSettingsByIndex,
                    pending.unapprovedSettingsByIndex,
                );
            } finally {
                await rm(unrelated, {
                    recursive: true,
                    force: true,
                });
            }
        } finally {
            await rm(parent, {
                recursive: true,
                force: true,
            });
            await rm(reviewCopy, {
                recursive: true,
                force: true,
            });
        }
    });
});

describe(forgetFolderSettings.name, () => {
    it('reads a settings file written after the folder was last read', async () => {
        const folder = await mkdtemp(join(dataDir, 'settings-forget-'));
        try {
            const beforeFile = await loadFolderSettings(folder);
            await mkdir(join(folder, '.agent-storm'));
            await writeFile(
                join(folder, '.agent-storm', 'agent-storm.config.json'),
                JSON.stringify({
                    reviewSkill: '/review-branch local',
                }),
            );
            const cached = await loadFolderSettings(folder);
            forgetFolderSettings(folder);

            assert.deepEquals(
                [
                    beforeFile,
                    cached,
                    await loadFolderSettings(folder),
                ],
                [
                    [],
                    [],
                    [
                        {
                            reviewSkill: '/review-branch local',
                        },
                    ],
                ],
            );
        } finally {
            await rm(folder, {
                recursive: true,
                force: true,
            });
        }
    });
});

describe(saveFolderSettingsApproval.name, () => {
    it('forgets every approved text of the repo when clearing, but not other repos', async () => {
        const folder = await mkdtemp(join(dataDir, 'folder-settings-'));
        try {
            const paths = await awaitedBlockingMap(
                [
                    'first-repo',
                    'second-repo',
                ],
                async (repo) => {
                    const settingsDir = join(folder, repo, '.agent-storm');
                    await mkdir(settingsDir, {
                        recursive: true,
                    });
                    return join(settingsDir, 'agent-storm.config.json');
                },
            );
            assert.isLengthExactly(paths, 2);
            const hashes = await awaitedBlockingMap(
                [
                    {
                        path: paths[0],
                        contents: '{"reviewSkill": "one"}',
                    },
                    {
                        path: paths[0],
                        contents: '{"reviewSkill": "two"}',
                    },
                    {
                        path: paths[1],
                        contents: '{"reviewSkill": "one"}',
                    },
                ],
                async ({path, contents}) => {
                    await writeFile(path, contents);
                    const contentHash = createHash('sha256').update(contents).digest('hex');
                    await saveFolderSettingsApproval({
                        path,
                        contentHash,
                        decision: FolderSettingsDecision.Approve,
                    });
                    return contentHash;
                },
            );
            assert.isLengthExactly(hashes, 3);
            await saveFolderSettingsApproval({
                path: paths[0],
                contentHash: hashes[1],
                decision: FolderSettingsDecision.Clear,
            });
            assert.deepEquals(
                (await loadAppState()).approvedFolderSettings?.map(({path}) => path),
                [
                    paths[1],
                ],
            );
        } finally {
            await rm(folder, {
                recursive: true,
                force: true,
            });
        }
    });
});
