import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdir, mkdtemp, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readPathEntries} from './path-entries.js';

async function withFolder(callback: (folder: string) => Promise<void>) {
    const folder = await mkdtemp(join(tmpdir(), 'path-entries-'));
    try {
        await callback(folder);
    } finally {
        await rm(folder, {
            recursive: true,
            force: true,
        });
    }
}

describe(readPathEntries.name, () => {
    it('lists a folder relative to cwd, counting a symlink to a folder as a folder', async () => {
        await withFolder(async (root) => {
            await mkdir(join(root, 'repo', 'src'), {
                recursive: true,
            });
            await mkdir(join(root, 'other'));
            await writeFile(join(root, 'repo', 'README.md'), '');
            await symlink(join(root, 'other'), join(root, 'repo', 'linked'));
            await symlink(join(root, 'missing'), join(root, 'repo', 'broken'));

            const entries = await readPathEntries({
                cwd: join(root, 'repo', 'src'),
                folder: '../',
                allowedFolders: [
                    root,
                ],
            });

            assert.deepEquals(
                entries.toSorted((left, right) => left.name.localeCompare(right.name)),
                [
                    {
                        name: 'broken',
                        isFolder: false,
                    },
                    {
                        name: 'linked',
                        isFolder: true,
                    },
                    {
                        name: 'README.md',
                        isFolder: false,
                    },
                    {
                        name: 'src',
                        isFolder: true,
                    },
                ],
            );
        });
    });

    it('is empty for a folder that does not exist or is a file', async () => {
        await withFolder(async (root) => {
            await writeFile(join(root, 'file.txt'), '');
            assert.deepEquals(
                [
                    await readPathEntries({
                        cwd: root,
                        folder: 'missing/',
                        allowedFolders: [
                            root,
                        ],
                    }),
                    await readPathEntries({
                        cwd: root,
                        folder: 'file.txt/',
                        allowedFolders: [
                            root,
                        ],
                    }),
                ],
                [
                    [],
                    [],
                ],
            );
        });
    });

    it('is empty outside every allowed folder', async () => {
        await withFolder(async (root) => {
            await mkdir(join(root, 'repos', 'app'), {
                recursive: true,
            });
            await mkdir(join(root, 'elsewhere'));
            await writeFile(join(root, 'elsewhere', 'notes.md'), '');
            const cwd = join(root, 'repos', 'app');
            const allowedFolders = [
                join(root, 'repos'),
                join(root, 'elsewhere'),
            ];
            assert.deepEquals(
                [
                    await readPathEntries({
                        cwd,
                        folder: '../',
                        allowedFolders,
                    }),
                    await readPathEntries({
                        cwd,
                        folder: '../../',
                        allowedFolders,
                    }),
                    await readPathEntries({
                        cwd,
                        folder: `${root}/`,
                        allowedFolders,
                    }),
                    await readPathEntries({
                        cwd,
                        folder: '../../elsewhere/',
                        allowedFolders,
                    }),
                ],
                [
                    [
                        {
                            name: 'app',
                            isFolder: true,
                        },
                    ],
                    [],
                    [],
                    [
                        {
                            name: 'notes.md',
                            isFolder: false,
                        },
                    ],
                ],
            );
        });
    });
});
