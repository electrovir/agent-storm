import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdtempSync, rmSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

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
    findTrustingFolder,
    isFolderTrusted,
    readTrustedFolders,
    saveFolderTrust,
    trustedFoldersPath,
} = await import('./folder-trust.js');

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
