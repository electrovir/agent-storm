import {GitFileChange} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {execFile} from 'node:child_process';
import {mkdir, mkdtemp, readFile, utimes, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {FileContentKind, FileReadStatus, FileWriteStatus} from '../files-api.js';
import {
    parseStatusChanges,
    rankSearchMatches,
    readFolderFile,
    readTree,
    renameFolderPath,
    resolveFolderPath,
    searchFolderFiles,
    writeFolderFile,
} from './folder-files.js';

const exec = promisify(execFile);

/** A repo with an ignored folder, a committed then modified file, and an untracked file. */
async function createRepo() {
    const folder = await mkdtemp(join(tmpdir(), 'agent-storm-files-'));
    await exec('git', [
        'init',
        '--initial-branch=main',
        folder,
    ]);
    await mkdir(join(folder, 'dist'));
    await mkdir(join(folder, 'src'));
    await writeFile(join(folder, '.gitignore'), 'dist/\n');
    await writeFile(join(folder, 'dist', 'out.js'), '');
    await writeFile(join(folder, 'src', 'file10.ts'), 'ten\n');
    await writeFile(join(folder, 'src', 'file2.ts'), 'two\n');
    await exec(
        'git',
        [
            'add',
            '.',
        ],
        {
            cwd: folder,
        },
    );
    await exec(
        'git',
        [
            '-c',
            'user.name=Test',
            '-c',
            'user.email=test@example.com',
            'commit',
            '-m',
            'init',
        ],
        {
            cwd: folder,
        },
    );
    await writeFile(join(folder, 'src', 'file2.ts'), 'two, edited\n');
    await writeFile(join(folder, 'notes.md'), '# notes\n');
    return folder;
}

describe(resolveFolderPath.name, () => {
    it('rejects a path that leaves the folder', () => {
        assert.throws(() => {
            return resolveFolderPath({
                folder: '/repo',
                path: '../secrets',
            });
        });
    });
    it('rejects an absolute path', () => {
        assert.throws(() => {
            return resolveFolderPath({
                folder: '/repo',
                path: '/etc/passwd',
            });
        });
    });
    it('rejects a NUL byte', () => {
        assert.throws(() => {
            return resolveFolderPath({
                folder: '/repo',
                path: 'a\0b',
            });
        });
    });
    it('rejects a sibling that shares the folder name prefix', () => {
        assert.throws(() => {
            return resolveFolderPath({
                folder: '/repo',
                path: '../repo-evil/x',
            });
        });
    });
    it('resolves the folder itself', () => {
        assert.strictEquals(
            resolveFolderPath({
                folder: '/repo',
                path: '',
            }),
            '/repo',
        );
    });
});

describe(parseStatusChanges.name, () => {
    it('skips rename sources and strips the subfolder prefix', () => {
        assert.deepEquals(
            parseStatusChanges({
                raw: [
                    'R  sub/new.ts',
                    'sub/old.ts',
                    ' M sub/a.ts',
                    'R  other/b.ts',
                    ' M sub/status-shaped.ts',
                    'MM sub/c.ts',
                ].join('\0'),
                prefix: 'sub/',
            }),
            [
                {
                    path: 'new.ts',
                    change: GitFileChange.Renamed,
                },
                {
                    path: 'a.ts',
                    change: GitFileChange.Modified,
                },
                {
                    path: 'c.ts',
                    change: GitFileChange.Modified,
                },
            ],
        );
    });
});

describe(rankSearchMatches.name, () => {
    it('ranks file name matches before shorter paths', () => {
        assert.deepEquals(
            rankSearchMatches({
                paths: [
                    'src/plugin/other.ts',
                    'a/b/c/plugin.ts',
                    'plugin.md',
                    'unrelated.ts',
                ],
                query: 'Plugin  ',
            }),
            [
                'plugin.md',
                'a/b/c/plugin.ts',
                'src/plugin/other.ts',
            ],
        );
    });
    it('matches nothing for a blank query', () => {
        assert.isLengthExactly(
            rankSearchMatches({
                paths: [
                    'a.ts',
                ],
                query: ' ',
            }),
            0,
        );
    });
});

describe(readTree.name, () => {
    it('lists folders with ignored entries and git changes', async () => {
        const folder = await createRepo();
        assert.deepEquals(
            await readTree({
                folder,
                paths: [
                    '',
                    'src',
                    'missing',
                ],
            }),
            {
                folders: [
                    {
                        path: '',
                        isMissing: false,
                        entries: [
                            {
                                name: 'dist',
                                isFolder: true,
                                isIgnored: true,
                            },
                            {
                                name: 'src',
                                isFolder: true,
                                isIgnored: false,
                            },
                            {
                                name: '.gitignore',
                                isFolder: false,
                                isIgnored: false,
                            },
                            {
                                name: 'notes.md',
                                isFolder: false,
                                isIgnored: false,
                            },
                        ],
                    },
                    {
                        path: 'src',
                        isMissing: false,
                        entries: [
                            {
                                name: 'file2.ts',
                                isFolder: false,
                                isIgnored: false,
                            },
                            {
                                name: 'file10.ts',
                                isFolder: false,
                                isIgnored: false,
                            },
                        ],
                    },
                    {
                        path: 'missing',
                        isMissing: true,
                        entries: [],
                    },
                ],
                changes: [
                    {
                        path: 'src/file2.ts',
                        change: GitFileChange.Modified,
                    },
                    {
                        path: 'notes.md',
                        change: GitFileChange.Untracked,
                    },
                ],
            },
        );
    });
    it('reports changes inside a folder with a leading space', async () => {
        const folder = join(await createRepo(), ' leading space');
        await mkdir(folder);
        await writeFile(join(folder, 'change.txt'), '');
        const tree = await readTree({
            folder,
            paths: [
                '',
            ],
        });
        assert.deepEquals(tree.changes, [
            {
                path: 'change.txt',
                change: GitFileChange.Untracked,
            },
        ]);
    });
    it('reports no changes outside a git repo', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'agent-storm-files-'));
        await writeFile(join(folder, 'a.txt'), '');
        assert.deepEquals(
            await readTree({
                folder,
                paths: [
                    '',
                ],
            }),
            {
                folders: [
                    {
                        path: '',
                        isMissing: false,
                        entries: [
                            {
                                name: 'a.txt',
                                isFolder: false,
                                isIgnored: false,
                            },
                        ],
                    },
                ],
                changes: [],
            },
        );
    });
});

describe(readFolderFile.name, () => {
    it('reads text, then reports it unchanged', async () => {
        const folder = await createRepo();
        const first = await readFolderFile({
            folder,
            path: 'notes.md',
            knownModifiedAtMs: 0,
        });
        assert.deepEquals(
            {
                status: first.status,
                kind: first.kind,
                text: first.text,
            },
            {
                status: FileReadStatus.Loaded,
                kind: FileContentKind.Text,
                text: '# notes\n',
            },
        );
        assert.strictEquals(
            (
                await readFolderFile({
                    folder,
                    path: 'notes.md',
                    knownModifiedAtMs: first.modifiedAtMs,
                })
            ).status,
            FileReadStatus.Unchanged,
        );
    });
    it('sends images as bytes and refuses binary files', async () => {
        const folder = await createRepo();
        await writeFile(
            join(folder, 'pixel.png'),
            Buffer.from([
                0x89,
                0x50,
                0x4e,
                0x47,
                0,
            ]),
        );
        await writeFile(
            join(folder, 'data.bin'),
            Buffer.from([
                0x61,
                0,
                0x62,
            ]),
        );
        const image = await readFolderFile({
            folder,
            path: 'pixel.png',
            knownModifiedAtMs: 0,
        });
        assert.deepEquals(
            [
                image.kind,
                image.mimeType,
                image.contentBase64,
                (
                    await readFolderFile({
                        folder,
                        path: 'data.bin',
                        knownModifiedAtMs: 0,
                    })
                ).status,
                (
                    await readFolderFile({
                        folder,
                        path: 'src',
                        knownModifiedAtMs: 0,
                    })
                ).status,
                (
                    await readFolderFile({
                        folder,
                        path: 'gone.txt',
                        knownModifiedAtMs: 0,
                    })
                ).status,
            ],
            [
                FileContentKind.Image,
                'image/png',
                'iVBORwA=',
                FileReadStatus.Binary,
                FileReadStatus.NotAFile,
                FileReadStatus.NotFound,
            ],
        );
    });
});

describe(writeFolderFile.name, () => {
    it('saves over the copy it read and refuses one that changed since', async () => {
        const folder = await createRepo();
        const path = join(folder, 'notes.md');
        const {modifiedAtMs} = await readFolderFile({
            folder,
            path: 'notes.md',
            knownModifiedAtMs: 0,
        });
        const saved = await writeFolderFile({
            folder,
            path: 'notes.md',
            text: 'mine',
            knownModifiedAtMs: modifiedAtMs,
            isOverwrite: false,
        });
        assert.strictEquals(saved.status, FileWriteStatus.Saved);

        const otherTimeMs = saved.modifiedAtMs + 60_000;
        await utimes(path, otherTimeMs / 1000, otherTimeMs / 1000);
        assert.deepEquals(
            await writeFolderFile({
                folder,
                path: 'notes.md',
                text: 'stale',
                knownModifiedAtMs: saved.modifiedAtMs,
                isOverwrite: false,
            }),
            {
                status: FileWriteStatus.Conflict,
                modifiedAtMs: otherTimeMs,
            },
        );
        assert.strictEquals(await readFile(path, 'utf8'), 'mine');

        await writeFolderFile({
            folder,
            path: 'notes.md',
            text: 'forced',
            knownModifiedAtMs: saved.modifiedAtMs,
            isOverwrite: true,
        });
        assert.strictEquals(await readFile(path, 'utf8'), 'forced');
    });
});

describe(renameFolderPath.name, () => {
    it('renames a file and refuses to overwrite another', async () => {
        const folder = await createRepo();
        assert.deepEquals(
            await renameFolderPath({
                folder,
                path: 'src/file2.ts',
                name: 'two.ts',
            }),
            {
                path: 'src/two.ts',
            },
        );
        assert.strictEquals(await readFile(join(folder, 'src', 'two.ts'), 'utf8'), 'two, edited\n');
        await assert.throws(
            renameFolderPath({
                folder,
                path: 'src/two.ts',
                name: 'file10.ts',
            }),
        );
        assert.strictEquals(await readFile(join(folder, 'src', 'file10.ts'), 'utf8'), 'ten\n');
    });
    it('refuses a name that would leave the folder', async () => {
        const folder = await createRepo();
        await assert.throws(
            renameFolderPath({
                folder,
                path: 'notes.md',
                name: '../notes.md',
            }),
        );
    });
});

describe(searchFolderFiles.name, () => {
    it('searches tracked and untracked files but not ignored ones', async () => {
        const folder = await createRepo();
        assert.deepEquals(
            await searchFolderFiles({
                folder,
                query: 's',
            }),
            {
                paths: [
                    'notes.md',
                    'src/file2.ts',
                    'src/file10.ts',
                ],
                isTruncated: false,
            },
        );
    });
    it('walks a folder outside git, skipping node_modules', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'agent-storm-files-'));
        await mkdir(join(folder, 'src', 'deep'), {
            recursive: true,
        });
        await mkdir(join(folder, 'node_modules', 'dep'), {
            recursive: true,
        });
        await writeFile(join(folder, 'src', 'deep', 'match.ts'), '');
        await writeFile(join(folder, 'node_modules', 'dep', 'match.js'), '');
        await writeFile(join(folder, 'other.ts'), '');
        assert.deepEquals(
            await searchFolderFiles({
                folder,
                query: 'match',
            }),
            {
                paths: [
                    'src/deep/match.ts',
                ],
                isTruncated: false,
            },
        );
    });
});
