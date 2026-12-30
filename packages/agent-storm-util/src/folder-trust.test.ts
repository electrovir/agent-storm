import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdtempSync, rmSync} from 'node:fs';
import {mkdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, parse, sep} from 'node:path';

/** The data folder is read when the modules load, so it's set before they're imported. */
const dataDir = mkdtempSync(join(tmpdir(), 'agent-storm-folder-trust-'));
process.env.AGENT_STORM_DATA_DIR = dataDir;
process.once('exit', () => {
    rmSync(dataDir, {
        recursive: true,
        force: true,
    });
});
const {
    assertFolderTrusted,
    checkReviewTrust,
    findFolderRefusal,
    findFolderTrust,
    findTrustingFolder,
    isFolderTrusted,
    parseReviewFolder,
    readFolderTrustLists,
    readRefusedFolders,
    readTrustedFolders,
    refuseFolderTrust,
    saveFolderTrust,
    saveReviewTrust,
    trustedFoldersPath,
    trustedReviewSourcesPath,
} = await import('./folder-trust.js');
const {manualReviewSkillDir, manualReviewStatePath} = await import('./manual-review-file.js');

describe(findTrustingFolder.name, () => {
    const trustedFolders = [
        '/repos',
        '/repos/owner',
        '/work/app',
    ];

    it('picks the nearest trusted folder that covers a folder', () => {
        assert.deepEquals(
            [
                '/repos/owner/app',
                '/repos/other',
                '/work/app',
            ].map((folder) => {
                return findTrustingFolder({
                    folder,
                    trustedFolders,
                });
            }),
            [
                '/repos/owner',
                '/repos',
                '/work/app',
            ],
        );
    });

    it('does not cover a sibling that shares a name prefix', () => {
        assert.isUndefined(
            findTrustingFolder({
                folder: '/work/application',
                trustedFolders,
            }),
        );
    });

    it('uses the nearest saved parent and sees changes to the saved paths', async () => {
        const workspace = join(dataDir, 'workspace');
        const project = join(workspace, 'project');
        const nestedFolder = join(project, 'src');
        const cousin = join(dataDir, 'workspace-other');
        await writeFile(
            trustedFoldersPath,
            JSON.stringify({
                folders: [
                    workspace,
                    project,
                ],
            }),
        );
        const saved = await readFolderTrustLists();
        const originalMatches = [
            project,
            nestedFolder,
            cousin,
        ].map((folder) => {
            return findTrustingFolder({
                folder,
                trustedFolders: saved.folders,
            });
        });
        await saveFolderTrust({
            folder: project,
            isTrusted: false,
        });
        const updated = await readFolderTrustLists();
        assert.deepEquals(
            {
                originalMatches,
                updatedMatch: findTrustingFolder({
                    folder: nestedFolder,
                    trustedFolders: updated.folders,
                }),
            },
            {
                originalMatches: [
                    project,
                    project,
                    undefined,
                ],
                updatedMatch: workspace,
            },
        );
    });

    it('finds a saved filesystem root alongside more specific paths', async () => {
        const {root} = parse(dataDir);
        const project = join(dataDir, 'project');
        await writeFile(
            trustedFoldersPath,
            JSON.stringify({
                folders: [
                    root,
                    project,
                ],
            }),
        );
        const {folders} = await readFolderTrustLists();
        assert.deepEquals(
            [
                root,
                dataDir,
                join(project, 'src'),
            ].map((folder) => {
                return findTrustingFolder({
                    folder,
                    trustedFolders: folders,
                });
            }),
            [
                root,
                root,
                project,
            ],
        );
    });

    it('keeps the saved spelling when an older path covers the folder', async () => {
        const workspace = join(dataDir, 'workspace');
        const olderPath = `${join(workspace, 'project')}${sep}..`;
        await writeFile(
            trustedFoldersPath,
            JSON.stringify({
                folders: [
                    workspace,
                    olderPath,
                ],
            }),
        );
        const {folders} = await readFolderTrustLists();
        assert.strictEquals(
            findTrustingFolder({
                folder: join(workspace, 'project'),
                trustedFolders: folders,
            }),
            olderPath,
        );
    });
});

describe(saveFolderTrust.name, () => {
    const parent = join(dataDir, 'repos');
    const child = join(parent, 'app');

    it('keeps both concurrent updates to different folders', async () => {
        await rm(trustedFoldersPath, {
            force: true,
        });
        const folders = [
            parent,
            child,
        ];
        await Promise.all(
            folders.map((folder) => {
                return saveFolderTrust({
                    folder,
                    isTrusted: true,
                });
            }),
        );
        assert.deepEquals(await readTrustedFolders(), folders);
    });

    it('forgets only the folder named, so a trusted parent still covers it', async () => {
        await rm(trustedFoldersPath, {
            force: true,
        });
        await saveFolderTrust({
            folder: parent,
            isTrusted: true,
        });
        await saveFolderTrust({
            folder: child,
            isTrusted: true,
        });
        await saveFolderTrust({
            folder: child,
            isTrusted: false,
        });
        const afterForgettingChild = {
            folders: await readTrustedFolders(),
            isChildTrusted: await isFolderTrusted(child),
        };
        await saveFolderTrust({
            folder: parent,
            isTrusted: false,
        });
        assert.deepEquals(
            {
                afterForgettingChild,
                afterForgettingParent: {
                    folders: await readTrustedFolders(),
                    isChildTrusted: await isFolderTrusted(child),
                },
            },
            {
                afterForgettingChild: {
                    folders: [
                        parent,
                    ],
                    isChildTrusted: true,
                },
                afterForgettingParent: {
                    folders: [],
                    isChildTrusted: false,
                },
            },
        );
    });

    it('trusts a folder once however many times it is saved', async () => {
        await rm(trustedFoldersPath, {
            force: true,
        });
        await saveFolderTrust({
            folder: child,
            isTrusted: true,
        });
        await saveFolderTrust({
            folder: child,
            isTrusted: true,
        });
        assert.deepEquals(await readTrustedFolders(), [
            child,
        ]);
    });
});

describe(refuseFolderTrust.name, () => {
    const folder = join(dataDir, 'refused');

    it('replaces trust with a refusal, and trusting again forgets the refusal', async () => {
        await rm(trustedFoldersPath, {
            force: true,
        });
        await saveFolderTrust({
            folder,
            isTrusted: true,
        });
        await refuseFolderTrust(folder);
        const afterRefusing = await readFolderTrustLists();
        assert.isTrue(Object.isFrozen(afterRefusing.refusedFolders));
        await saveFolderTrust({
            folder,
            isTrusted: true,
        });
        assert.deepEquals(
            {
                afterRefusing,
                afterTrusting: await readFolderTrustLists(),
            },
            {
                afterRefusing: {
                    folders: [],
                    refusedFolders: [
                        folder,
                    ],
                },
                afterTrusting: {
                    folders: [
                        folder,
                    ],
                    refusedFolders: [],
                },
            },
        );
    });

    it('reads a file saved without refusals', async () => {
        await writeFile(
            trustedFoldersPath,
            JSON.stringify({
                folders: [
                    folder,
                ],
            }),
        );
        assert.deepEquals(await readRefusedFolders(), []);
    });
});

describe(readTrustedFolders.name, () => {
    it('stops trusting folders once the file is deleted', async () => {
        await rm(trustedFoldersPath, {
            force: true,
        });
        await saveFolderTrust({
            folder: dataDir,
            isTrusted: true,
        });
        assert.isLengthExactly(await readTrustedFolders(), 1);
        await rm(trustedFoldersPath);
        assert.deepEquals(await readTrustedFolders(), []);
    });
});

describe(assertFolderTrusted.name, () => {
    it('throws for an untrusted folder and passes for a trusted one', async () => {
        const folder = join(dataDir, 'work', 'app');
        await rm(trustedFoldersPath, {
            force: true,
        });
        await assert.throws(assertFolderTrusted(folder), {
            matchMessage: 'Trust',
        });
        await saveFolderTrust({
            folder: join(dataDir, 'work'),
            isTrusted: true,
        });
        await assertFolderTrusted(folder);
    });
});

describe(findFolderTrust.name, () => {
    const reviewCopy = join(manualReviewSkillDir, 'owner', 'repo', '7');
    const originFolder = join(dataDir, 'work', 'repo');

    async function writeReview(entry: Readonly<Record<string, unknown>>) {
        await mkdir(manualReviewSkillDir, {
            recursive: true,
        });
        await writeFile(
            manualReviewStatePath,
            JSON.stringify({
                'Owner/Repo': {
                    feature: {
                        prNumber: 7,
                        ...entry,
                    },
                },
            }),
        );
    }

    async function forgetAllTrust() {
        await Promise.all(
            [
                trustedFoldersPath,
                trustedReviewSourcesPath,
            ].map(async (path) => {
                await rm(path, {
                    force: true,
                });
            }),
        );
    }

    async function findReviewCopyTrust() {
        return await findFolderTrust({
            folder: join(reviewCopy, 'src'),
            trustedFolders: await readTrustedFolders(),
        });
    }

    it('keeps a local review copy untrusted under a trusted parent', async () => {
        assert.isUndefined(
            await findFolderTrust({
                folder: join(manualReviewSkillDir, 'repo', 'local-copy'),
                trustedFolders: [dataDir],
                readReviewFile() {
                    throw new Error('A local review copy has no PR state to read.');
                },
            }),
        );
    });

    it('trusts a review copy only once its source and its author are trusted', async () => {
        await forgetAllTrust();
        await writeReview({
            author: 'Someone',
        });
        await saveFolderTrust({
            folder: dataDir,
            isTrusted: true,
        });
        const withParentTrusted = await findReviewCopyTrust();
        await saveReviewTrust({
            kind: 'repo',
            name: 'owner/repo',
        });
        const withRepoTrusted = await findReviewCopyTrust();
        await saveReviewTrust({
            kind: 'author',
            name: 'someone',
        });
        const withAuthorTrusted = await findReviewCopyTrust();
        assert.deepEquals(
            [
                withParentTrusted,
                withRepoTrusted,
                withAuthorTrusted,
            ],
            [
                undefined,
                undefined,
                reviewCopy,
            ],
        );
    });

    it('trusts a review copy started from a trusted folder by its author alone', async () => {
        await forgetAllTrust();
        await writeReview({
            author: 'someone',
            originFolder,
        });
        await saveReviewTrust({
            kind: 'author',
            name: 'someone',
        });
        const withOriginUntrusted = await findReviewCopyTrust();
        await saveFolderTrust({
            folder: originFolder,
            isTrusted: true,
        });
        assert.deepEquals(
            [
                withOriginUntrusted,
                await findReviewCopyTrust(),
            ],
            [
                undefined,
                reviewCopy,
            ],
        );
    });
});

describe(parseReviewFolder.name, () => {
    it('reads the PR from a folder inside its review copy', () => {
        assert.deepEquals(
            parseReviewFolder(join(manualReviewSkillDir, 'owner', 'repo', '7', 'src')),
            {
                owner: 'owner',
                repoName: 'repo',
                number: 7,
            },
        );
    });

    it('rejects a review root, a non-numeric number, and a folder outside the review root', () => {
        assert.deepEquals(
            [
                manualReviewSkillDir,
                join(manualReviewSkillDir, 'owner', 'repo', 'local-copy'),
                join(dataDir, 'owner', 'repo', '7'),
            ].map(parseReviewFolder),
            [
                undefined,
                undefined,
                undefined,
            ],
        );
    });
});

describe(checkReviewTrust.name, () => {
    const sources = {
        repo: [],
        owner: [
            'owner',
        ],
        author: [
            'someone',
        ],
    };

    it('trusts a repo through its owner and an author by case-insensitive name', () => {
        assert.deepEquals(
            checkReviewTrust({
                sources,
                owner: 'Owner',
                repoName: 'repo',
                author: 'Someone',
            }),
            {
                isSourceTrusted: true,
                isAuthorTrusted: true,
            },
        );
    });

    it('never trusts an empty author', () => {
        assert.deepEquals(
            checkReviewTrust({
                sources: {
                    ...sources,
                    author: [
                        '',
                    ],
                },
                owner: 'other',
                repoName: 'repo',
                author: '',
            }),
            {
                isSourceTrusted: false,
                isAuthorTrusted: false,
            },
        );
    });
});

describe(findFolderRefusal.name, () => {
    const refusedFolders = [
        '/repos/refused',
    ];

    it('finds the refusal that covers a folder that is not trusted', () => {
        assert.strictEquals(
            findFolderRefusal({
                folder: '/repos/refused/app',
                trustedFolder: undefined,
                refusedFolders,
            }),
            '/repos/refused',
        );
    });

    it('lets a trust win over a refusal', () => {
        assert.isUndefined(
            findFolderRefusal({
                folder: '/repos/refused/app',
                trustedFolder: '/repos/refused/app',
                refusedFolders,
            }),
        );
    });
});

describe('review copy trust saving', () => {
    it('refuses to trust a review copy by its path', async () => {
        await assert.throws(
            saveFolderTrust({
                folder: join(manualReviewSkillDir, 'owner', 'repo', '7'),
                isTrusted: true,
            }),
        );
    });

    it('rejects a blank trust name', async () => {
        await assert.throws(
            saveReviewTrust({
                kind: 'repo',
                name: '  ',
            }),
        );
    });
});
