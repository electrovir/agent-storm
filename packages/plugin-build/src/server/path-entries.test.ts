import {assert} from '@augment-vir/assert';
import {createArray} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import fsPromises, {mkdir, mkdtemp, rm, symlink, writeFile} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import os, {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mock} from 'node:test';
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
    it('expands a leading tilde using the literal home path', async () => {
        await withFolder(async (root) => {
            const home = join(root, 'home-$&');
            await mkdir(home);
            await writeFile(join(home, 'notes.txt'), '');
            const homedir = mock.method(os, 'homedir', () => home);
            syncBuiltinESMExports();
            try {
                const relativeEntries = await readPathEntries({
                    cwd: home,
                    folder: '.',
                    allowedFolders: [
                        root,
                    ],
                });
                const plainHomeLookups = homedir.mock.callCount();
                const homeEntries = await readPathEntries({
                    cwd: root,
                    folder: '~/',
                    allowedFolders: [
                        '~',
                    ],
                });
                const entries = [
                    {
                        name: 'notes.txt',
                        isFolder: false,
                    },
                ];
                assert.deepEquals(
                    {
                        relativeEntries,
                        homeEntries,
                        plainHomeLookups,
                    },
                    {
                        relativeEntries: entries,
                        homeEntries: entries,
                        plainHomeLookups: 0,
                    },
                );
            } finally {
                homedir.mock.restore();
                syncBuiltinESMExports();
            }
        });
    });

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

    it('shares pending directory reads across allowed requests for the same path', async () => {
        await withFolder(async (root) => {
            const repo = join(root, 'repo');
            const other = join(root, 'other');
            await mkdir(repo);
            await mkdir(other);
            await symlink(other, join(repo, 'linked'));
            await writeFile(join(other, 'notes.txt'), '');
            const request = {
                cwd: repo,
                folder: '.',
                allowedFolders: [
                    root,
                ],
            };
            const readdir = mock.method(fsPromises, 'readdir');
            const stat = mock.method(fsPromises, 'stat');
            syncBuiltinESMExports();
            try {
                const requestCount = 16;
                const [
                    listings,
                    refused,
                    distinct,
                ] = await Promise.all([
                    createArray(requestCount, (index) => {
                        return readPathEntries(
                            index % 2
                                ? request
                                : {
                                      cwd: other,
                                      folder: '../repo',
                                      allowedFolders: [
                                          repo,
                                      ],
                                  },
                        );
                    }),
                    readPathEntries({
                        ...request,
                        allowedFolders: [
                            other,
                        ],
                    }),
                    readPathEntries({
                        ...request,
                        folder: '../other',
                    }),
                ]);
                assert.strictEquals(readdir.mock.callCount(), 2);
                assert.strictEquals(stat.mock.callCount(), 1);
                assert.deepEquals(refused, []);
                assert.deepEquals(distinct, [
                    {
                        name: 'notes.txt',
                        isFolder: false,
                    },
                ]);
                const linked = {
                    name: 'linked',
                    isFolder: true,
                };
                assert.deepEquals(
                    listings,
                    createArray(requestCount, () => [linked]),
                );

                await writeFile(join(repo, 'new.txt'), '');
                assert.deepEquals(
                    (await readPathEntries(request)).toSorted((left, right) => {
                        return left.name.localeCompare(right.name);
                    }),
                    [
                        linked,
                        {
                            name: 'new.txt',
                            isFolder: false,
                        },
                    ],
                );
                assert.strictEquals(readdir.mock.callCount(), 3);
            } finally {
                readdir.mock.restore();
                stat.mock.restore();
                syncBuiltinESMExports();
            }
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
