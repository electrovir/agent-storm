// cspell:words unstages, endobj, filemode

import {GitDiffSide, GitFileChange, maxDiffFileBytes, maxDiffFileLines} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {awaitedForEach, createArray, selectFrom} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {execFile} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {
    appendFile,
    chmod,
    mkdtemp,
    readdir,
    readFile,
    rename,
    rm,
    symlink,
    writeFile,
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename, join} from 'node:path';
import {promisify} from 'node:util';
import {hasCompleteCommittedDiff} from '../util/diff-status.js';

/**
 * Git writes need a trusted folder, and the data folder is read when `agent-storm-util` loads, so
 * it's set before the modules are imported.
 */
const dataDir = mkdtempSync(join(tmpdir(), 'agent-storm-diff-data-'));
process.env.AGENT_STORM_DATA_DIR = dataDir;
process.once('exit', () => {
    rmSync(dataDir, {
        recursive: true,
        force: true,
    });
});
const {gitTimeout, runCommand, saveFolderTrust, startPerfTrace} = await import('agent-storm-util');
const {
    discardFileChanges,
    discardHunkChanges,
    discardUnstagedChanges,
    getDiffFileContents,
    getDiffStatus,
    getPullRequestStatus,
    moveHunkAcrossIndex,
    setFilesStaged,
    setFileStaged,
    setSideStaged,
} = await import('./git-diff.js');

const exec = promisify(execFile);

const committedLines = [
    'one',
    'two',
    'three',
    'four',
    'five',
];

async function createEmptyRepo() {
    const folder = await mkdtemp(join(tmpdir(), 'agent-storm-diff-'));
    await exec('git', [
        'init',
        '--initial-branch=main',
        folder,
    ]);
    await saveFolderTrust({
        folder,
        isTrusted: true,
    });
    return folder;
}

/** A repo whose only file is {@link committedLines}, committed, plus that file's absolute path. */
async function createRepo(
    path = 'file.txt',
    {executable = false}: Readonly<{executable?: boolean | undefined}> = {},
) {
    const folder = await createEmptyRepo();
    const filePath = join(folder, path);
    await exec('git', [
        '-C',
        folder,
        'config',
        'user.email',
        'test@example.com',
    ]);
    await exec('git', [
        '-C',
        folder,
        'config',
        'user.name',
        'test',
    ]);
    /** The tests read the file's bytes, which Windows CI's default `true` would turn into CRLF. */
    await exec('git', [
        '-C',
        folder,
        'config',
        'core.autocrlf',
        'false',
    ]);
    await writeFile(filePath, `${committedLines.join('\n')}\n`);
    await exec('git', [
        '-C',
        folder,
        'add',
        ...(executable ? ['--chmod=+x'] : []),
        '.',
    ]);
    await exec('git', [
        '-C',
        folder,
        'commit',
        '-m',
        'initial',
    ]);
    return {
        folder,
        filePath,
    };
}

async function stageRename({
    folder,
    originalPath,
    renamedPath,
}: Readonly<{folder: string; originalPath: string; renamedPath: string}>) {
    await exec('git', [
        '-C',
        folder,
        'config',
        'status.renames',
        'true',
    ]);
    await exec('git', [
        '-C',
        folder,
        'mv',
        '--',
        originalPath,
        renamedPath,
    ]);
}

/** Both edited lines, so a discard that took the wrong range out is visible in the result. */
async function writeTwoEdits(filePath: string): Promise<void> {
    await writeFile(
        filePath,
        [
            'one',
            'TWO',
            'three',
            'FOUR',
            'five',
            '',
        ].join('\n'),
    );
}

/**
 * An untracked file alongside an edit to the committed one. Untracked is the case worth covering:
 * it has no `HEAD` state, so staging and discarding it both take a different branch than a plain
 * modification does.
 */
async function writeEditAndUntracked({
    folder,
    filePath,
}: Readonly<{folder: string; filePath: string}>): Promise<void> {
    await writeTwoEdits(filePath);
    await writeFile(join(folder, 'new.txt'), 'brand new\n');
}

describe(getDiffStatus.name, () => {
    it('reports failed status reads from the file list and bulk actions', async () => {
        const {folder, filePath} = await createRepo();
        try {
            /**
             * Restoring the index can hide edits that match the cached file size and modification
             * time.
             */
            await appendFile(filePath, 'another line\n');
            const before = await getDiffStatus(folder);
            assert.isLengthExactly(before.unstaged, 1);
            const indexPath = join(folder, '.git', 'index');
            const originalIndex = await readFile(indexPath);
            await writeFile(indexPath, 'Incomplete index\n');

            await Promise.all(
                [
                    getDiffStatus(folder),
                    setSideStaged({
                        folder,
                        side: GitDiffSide.Unstaged,
                    }),
                    setSideStaged({
                        folder,
                        side: GitDiffSide.Staged,
                    }),
                    discardUnstagedChanges(folder),
                ].map((operation) => {
                    return assert.throws(operation, {
                        matchMessage: /Could not read Git status/,
                    });
                }),
            );

            await writeFile(indexPath, originalIndex);
            assert.deepEquals(await getDiffStatus(folder), before);
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('lists untracked files with just a status read', async () => {
        const folder = await createEmptyRepo();
        try {
            const path = 'untracked.txt';
            await writeFile(join(folder, path), 'new\n');
            await startPerfTrace(async ({spans}) => {
                assert.deepEquals(
                    {
                        ...(await getDiffStatus(folder)),
                        commands: spans.map(({name}) => name),
                    },
                    {
                        staged: [],
                        unstaged: [
                            {
                                path,
                                change: GitFileChange.Untracked,
                                oldPath: undefined,
                                insertions: 0,
                                deletions: 0,
                            },
                        ],
                        pullRequest: [],
                        commands: [
                            'git status',
                        ],
                    },
                );
            });
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('shares checkout configuration between staged and unstaged line counts', async () => {
        const {folder, filePath} = await createRepo();
        const path = basename(filePath);
        try {
            await appendFile(filePath, 'staged line\n');
            await exec('git', [
                '-C',
                folder,
                'add',
                '--',
                path,
            ]);
            await appendFile(filePath, 'unstaged line\n');
            await saveFolderTrust({
                folder,
                isTrusted: false,
            });

            await startPerfTrace(async ({spans}) => {
                const file = {
                    path,
                    change: GitFileChange.Modified,
                    oldPath: undefined,
                    insertions: 1,
                    deletions: 0,
                };
                assert.deepEquals(
                    {
                        ...(await getDiffStatus(folder)),
                        commands: spans.map(({name}) => name).toSorted(),
                    },
                    {
                        staged: [
                            file,
                        ],
                        unstaged: [
                            file,
                        ],
                        pullRequest: [],
                        commands: [
                            'git config',
                            'git config',
                            'git diff',
                            'git diff',
                            'git status',
                        ],
                    },
                );
            });
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('counts staged lines before the first commit', async () => {
        const folder = await createEmptyRepo();
        try {
            const path = 'file.txt';
            await writeFile(join(folder, path), 'first\nsecond\n');
            await exec('git', [
                '-C',
                folder,
                'add',
                '--',
                path,
            ]);

            const status = await getDiffStatus(folder);
            assert.deepEquals(status.staged, [
                {
                    path,
                    change: GitFileChange.Added,
                    oldPath: undefined,
                    insertions: 2,
                    deletions: 0,
                },
            ]);
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('counts staged rename edits against the original file', async () => {
        const {folder, filePath} = await createRepo();
        try {
            const originalPath = basename(filePath);
            const renamedPath = 'renamed [draft].txt';
            await exec('git', [
                '-C',
                folder,
                'config',
                'diff.renames',
                'false',
            ]);
            await stageRename({
                folder,
                originalPath,
                renamedPath,
            });
            const beforeEdit = await getDiffStatus(folder);
            await writeTwoEdits(join(folder, renamedPath));
            await exec('git', [
                '-C',
                folder,
                'add',
                '--',
                renamedPath,
            ]);
            const afterEdit = await getDiffStatus(folder);
            const renamedFile = {
                path: renamedPath,
                change: GitFileChange.Renamed,
                oldPath: originalPath,
            };
            assert.deepEquals(
                [
                    beforeEdit.staged,
                    afterEdit.staged,
                ],
                [
                    [
                        {
                            ...renamedFile,
                            insertions: 0,
                            deletions: 0,
                        },
                    ],
                    [
                        {
                            ...renamedFile,
                            insertions: 2,
                            deletions: 2,
                        },
                    ],
                ],
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('keeps an unstaged edit stable when its staged rename is committed', async () => {
        const {folder, filePath} = await createRepo();
        try {
            const originalPath = basename(filePath);
            const renamedPath = 'renamed.txt';
            await stageRename({
                folder,
                originalPath,
                renamedPath,
            });
            await writeTwoEdits(join(folder, renamedPath));
            const beforeCommit = await getDiffStatus(folder);
            await exec('git', [
                '-C',
                folder,
                'commit',
                '-m',
                'Rename file',
            ]);
            const afterCommit = await getDiffStatus(folder);
            const unstaged = [
                {
                    path: renamedPath,
                    change: GitFileChange.Modified,
                    oldPath: undefined,
                    insertions: 2,
                    deletions: 2,
                },
            ];
            assert.deepEquals(
                {
                    stagedOriginalPaths: beforeCommit.staged.map(({oldPath}) => oldPath),
                    before: beforeCommit.unstaged,
                    after: afterCommit.unstaged,
                },
                {
                    stagedOriginalPaths: [originalPath],
                    before: unstaged,
                    after: unstaged,
                },
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('keeps both real paths and the staged edit when Git reports a working-tree rename', async () => {
        const {folder, filePath} = await createRepo();
        try {
            const originalPath = basename(filePath);
            const renamedPath = 'renamed [draft].txt';
            await writeTwoEdits(filePath);
            await exec(
                'git',
                [
                    'add',
                    '--',
                    originalPath,
                ],
                {
                    cwd: folder,
                },
            );
            await exec(
                'git',
                [
                    'config',
                    'status.renames',
                    'true',
                ],
                {
                    cwd: folder,
                },
            );
            await rename(filePath, join(folder, renamedPath));
            await exec(
                'git',
                [
                    'add',
                    '--intent-to-add',
                    '--',
                    renamedPath,
                ],
                {
                    cwd: folder,
                },
            );
            await writeFile(join(folder, 'untracked.txt'), 'Untracked file.\n');

            const status = await getDiffStatus(folder);
            assert.deepEquals(
                {
                    staged: status.staged,
                    unstaged: status.unstaged.toSorted((first, second) => {
                        return first.path.localeCompare(second.path);
                    }),
                },
                {
                    staged: [
                        {
                            path: originalPath,
                            change: GitFileChange.Modified,
                            oldPath: undefined,
                            insertions: 2,
                            deletions: 2,
                        },
                    ],
                    unstaged: [
                        {
                            path: originalPath,
                            change: GitFileChange.Deleted,
                            oldPath: undefined,
                            insertions: 0,
                            deletions: committedLines.length,
                        },
                        {
                            path: renamedPath,
                            change: GitFileChange.Added,
                            oldPath: undefined,
                            insertions: committedLines.length,
                            deletions: 0,
                        },
                        {
                            path: 'untracked.txt',
                            change: GitFileChange.Untracked,
                            oldPath: undefined,
                            insertions: 0,
                            deletions: 0,
                        },
                    ],
                },
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });
});

describe(setFilesStaged.name, () => {
    it('unstages a rename and another file together, then stages the requested file again', async () => {
        const {folder, filePath} = await createRepo('original.txt');
        const renamedPath = join(folder, 'renamed.txt');
        try {
            await rename(filePath, renamedPath);
            await Promise.all([
                writeFile(join(folder, 'again.txt'), 'stage this again\n'),
                writeFile(join(folder, 'keep.txt'), 'keep this staged\n'),
            ]);
            await setSideStaged({
                folder,
                side: GitDiffSide.Unstaged,
            });
            await appendFile(renamedPath, 'working edit\n');

            await startPerfTrace(async ({spans}) => {
                await setFilesStaged({
                    folder,
                    targets: [
                        {
                            side: GitDiffSide.Staged,
                            path: 'renamed.txt',
                        },
                        {
                            side: GitDiffSide.Staged,
                            path: 'again.txt',
                        },
                        {
                            side: GitDiffSide.Unstaged,
                            path: 'again.txt',
                        },
                    ],
                });
                assert.deepEquals(
                    spans
                        .map(({name}) => name)
                        .filter((name) => {
                            return name.startsWith('git restore') || name.startsWith('git add');
                        })
                        .map((name) => name.split(' ').slice(0, 2).join(' ')),
                    [
                        'git restore',
                        'git add',
                    ],
                );
            });
            const {stdout} = await exec('git', [
                '-C',
                folder,
                'ls-files',
                '-z',
            ]);
            assert.deepEquals(
                {
                    indexPaths: stdout.split('\0').filter(Boolean),
                    workingContents: await readFile(renamedPath, 'utf8'),
                },
                {
                    indexPaths: [
                        'again.txt',
                        'keep.txt',
                        'original.txt',
                    ],
                    workingContents: `${committedLines.join('\n')}\nworking edit\n`,
                },
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });
});

describe(setSideStaged.name, () => {
    it('stages tracked edits and untracked files in one Git write', async () => {
        const {folder, filePath} = await createRepo('file [draft].txt');
        try {
            await writeEditAndUntracked({
                folder,
                filePath,
            });
            await startPerfTrace(async ({spans}) => {
                await setSideStaged({
                    folder,
                    side: GitDiffSide.Unstaged,
                });
                assert.isLengthExactly(
                    spans.filter(({name}) => name.startsWith('git add')),
                    1,
                );
            });
            const status = await getDiffStatus(folder);
            assert.deepEquals(
                {
                    staged: status.staged.map((file) => file.path).toSorted(),
                    unstaged: status.unstaged.map((file) => file.path),
                },
                {
                    staged: [
                        basename(filePath),
                        'new.txt',
                    ],
                    unstaged: [],
                },
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('unstages every staged file in one Git restore', async () => {
        const {folder, filePath} = await createRepo();
        try {
            await writeEditAndUntracked({
                folder,
                filePath,
            });
            await setSideStaged({
                folder,
                side: GitDiffSide.Unstaged,
            });
            await startPerfTrace(async ({spans}) => {
                await setSideStaged({
                    folder,
                    side: GitDiffSide.Staged,
                });
                assert.isLengthExactly(
                    spans.filter(({name}) => name.startsWith('git restore')),
                    1,
                );
            });
            const status = await getDiffStatus(folder);
            assert.deepEquals(
                {
                    staged: status.staged.map((file) => file.path),
                    unstaged: status.unstaged.map((file) => file.path).toSorted(),
                },
                {
                    staged: [],
                    unstaged: [
                        'file.txt',
                        'new.txt',
                    ],
                },
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('unstages before the first commit and preserves working edits', async () => {
        const folder = await createEmptyRepo();
        try {
            const path = 'file.txt';
            const secondPath = 'new [draft].txt';
            const filePath = join(folder, path);
            await Promise.all([
                writeFile(filePath, 'initial staged version\n'),
                writeFile(join(folder, secondPath), 'initial new file\n'),
            ]);
            await setSideStaged({
                folder,
                side: GitDiffSide.Unstaged,
            });
            const contents = 'working version\n';
            await writeFile(filePath, contents);

            await setSideStaged({
                folder,
                side: GitDiffSide.Staged,
            });
            const status = await getDiffStatus(folder);
            assert.deepEquals(
                {
                    staged: status.staged,
                    unstaged: status.unstaged.map((file) => file.path),
                    contents: await readFile(filePath, 'utf8'),
                },
                {
                    staged: [],
                    unstaged: [
                        path,
                        secondPath,
                    ],
                    contents,
                },
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('unstages both paths of a rename through either action', async () => {
        const {folder, filePath} = await createRepo();
        try {
            const path = 'renamed [draft].txt';
            await stageRename({
                folder,
                originalPath: basename(filePath),
                renamedPath: path,
            });
            const contents = [
                ...committedLines,
                'six',
                '',
            ].join('\n');
            await writeFile(join(folder, path), contents);

            await setFileStaged({
                folder,
                path,
                side: GitDiffSide.Staged,
            });
            assert.isLengthExactly((await getDiffStatus(folder)).staged, 0);

            await setSideStaged({
                folder,
                side: GitDiffSide.Unstaged,
            });
            await setSideStaged({
                folder,
                side: GitDiffSide.Staged,
            });
            assert.deepEquals(
                {
                    staged: (await getDiffStatus(folder)).staged,
                    contents: await readFile(join(folder, path), 'utf8'),
                },
                {
                    staged: [],
                    contents,
                },
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });
});

describe(discardFileChanges.name, () => {
    it('refuses to delete what Git does not list as untracked, or reach through a symlink', async () => {
        const {folder} = await createRepo();
        const outsideFolder = await mkdtemp(join(tmpdir(), 'agent-storm-diff-outside-'));
        try {
            await writeFile(join(folder, '.gitignore'), '.env\n');
            await writeFile(join(folder, '.env'), 'secret\n');
            await writeFile(join(outsideFolder, 'outside.txt'), 'outside\n');
            await symlink(outsideFolder, join(folder, 'linked'));

            await assert.throws(
                discardFileChanges({
                    folder,
                    path: '.env',
                }),
                {
                    matchMessage: /doesn't list it as untracked/,
                },
            );
            await assert.throws(
                discardFileChanges({
                    folder,
                    path: '.git',
                }),
                {
                    matchMessage: /doesn't list it as untracked/,
                },
            );
            await assert.throws(
                discardFileChanges({
                    folder,
                    path: 'linked/outside.txt',
                }),
                {
                    matchMessage: /outside the repo/,
                },
            );
            assert.deepEquals(
                {
                    env: await readFile(join(folder, '.env'), 'utf8'),
                    gitHead: (await readFile(join(folder, '.git', 'HEAD'), 'utf8')).trim(),
                    outside: await readFile(join(outsideFolder, 'outside.txt'), 'utf8'),
                },
                {
                    env: 'secret\n',
                    gitHead: 'ref: refs/heads/main',
                    outside: 'outside\n',
                },
            );
        } finally {
            await Promise.all(
                [
                    folder,
                    outsideFolder,
                ].map(async (path) => {
                    await rm(path, {
                        force: true,
                        recursive: true,
                    });
                }),
            );
        }
    });

    it('restores a staged rename once its original location is clear', async () => {
        const {folder, filePath} = await createRepo();
        try {
            const path = 'renamed [draft].txt';
            const request = {
                folder,
                path,
            };
            const committedContents = await readFile(filePath, 'utf8');
            await stageRename({
                folder,
                originalPath: basename(filePath),
                renamedPath: path,
            });
            const originalContents = 'New work at the original location.\n';
            const renamedContents = `${committedContents}Additional edit.\n`;
            await writeFile(filePath, originalContents);
            await writeFile(join(folder, path), renamedContents);
            const before = await getDiffStatus(folder);

            await assert.throws(discardFileChanges(request), {
                matchMessage: /original path .* already exists/,
            });
            assert.deepEquals(
                {
                    status: await getDiffStatus(folder),
                    original: await readFile(filePath, 'utf8'),
                    renamed: await readFile(join(folder, path), 'utf8'),
                },
                {
                    status: before,
                    original: originalContents,
                    renamed: renamedContents,
                },
            );

            await rm(filePath);
            await discardFileChanges(request);
            assert.deepEquals(
                {
                    status: await getDiffStatus(folder),
                    contents: await readFile(filePath, 'utf8'),
                },
                {
                    status: {
                        staged: [],
                        unstaged: [],
                        pullRequest: [],
                    },
                    contents: committedContents,
                },
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('restores the original spelling after a case-only rename', async () => {
        const originalPath = 'File.txt';
        const {folder, filePath} = await createRepo(originalPath);
        try {
            const path = 'file.txt';
            const committedContents = await readFile(filePath, 'utf8');
            await stageRename({
                folder,
                originalPath,
                renamedPath: path,
            });
            await discardFileChanges({
                folder,
                path,
            });
            assert.deepEquals(
                {
                    paths: (await readdir(folder)).filter((name) => name !== '.git'),
                    contents: await readFile(filePath, 'utf8'),
                    staged: (await getDiffStatus(folder)).staged,
                },
                {
                    paths: [originalPath],
                    contents: committedContents,
                    staged: [],
                },
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });
});

describe(discardUnstagedChanges.name, () => {
    it('preserves working edits when the tracked blob is missing', async () => {
        const {folder, filePath} = await createRepo();
        try {
            const path = basename(filePath);
            const objectId = (
                await exec('git', [
                    '-C',
                    folder,
                    'rev-parse',
                    `:${path}`,
                ])
            ).stdout.trim();
            await rm(join(folder, '.git', 'objects', objectId.slice(0, 2), objectId.slice(2)));
            const contents = 'working edit\n';
            await writeFile(filePath, contents);

            await assert.throws(
                discardFileChanges({
                    folder,
                    path,
                }),
                {
                    matchMessage: /Could not read the Git version/,
                },
            );
            await assert.throws(discardUnstagedChanges(folder), {
                matchMessage: /Could not read the Git version/,
            });
            assert.strictEquals(await readFile(filePath, 'utf8'), contents);
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('restores the working tree from the index and deletes untracked files', async () => {
        const {folder, filePath} = await createRepo();
        try {
            await writeEditAndUntracked({
                folder,
                filePath,
            });
            /** Staged, so the discard has something it must leave behind. */
            await exec('git', [
                '-C',
                folder,
                'add',
                'file.txt',
            ]);
            /** One more edit on top of what's staged: this is the only part that should go. */
            await writeFile(
                filePath,
                [
                    'ONE',
                    'TWO',
                    'three',
                    'FOUR',
                    'five',
                    '',
                ].join('\n'),
            );
            await discardUnstagedChanges(folder);
            const status = await getDiffStatus(folder);
            assert.deepEquals(
                {
                    committedFile: await readFile(filePath, 'utf8'),
                    untrackedFileExists: await readFile(join(folder, 'new.txt'), 'utf8').then(
                        () => true,
                        () => false,
                    ),
                    staged: status.staged.map((file) => file.path),
                    unstaged: status.unstaged.map((file) => file.path),
                },
                {
                    committedFile: [
                        'one',
                        'TWO',
                        'three',
                        'FOUR',
                        'five',
                        '',
                    ].join('\n'),
                    untrackedFileExists: false,
                    staged: ['file.txt'],
                    unstaged: [],
                },
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('treats an untracked path that is already gone as nothing to discard', async () => {
        const {folder} = await createRepo();
        try {
            await writeFile(join(folder, 'gone.txt'), 'untracked\n');
            await discardFileChanges({
                folder,
                path: 'gone.txt',
            });
            await discardFileChanges({
                folder,
                path: 'gone.txt',
            });
            assert.strictEquals(
                await readFile(join(folder, 'gone.txt'), 'utf8').then(
                    () => true,
                    () => false,
                ),
                false,
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });
});

describe(moveHunkAcrossIndex.name, () => {
    it('stages and discards a new symbolic link with its Git file mode', async () => {
        const folder = await createEmptyRepo();
        try {
            const request = {
                folder,
                path: 'link.txt',
                side: GitDiffSide.Unstaged,
                fromOldLine: 0,
                toOldLine: 0,
                fromNewLine: 0,
                toNewLine: 1,
            };
            const target = 'target.txt';
            const link = join(folder, request.path);
            await symlink(target, link, 'file');
            await discardHunkChanges(request);
            const afterDiscard = await readdir(folder);

            await symlink(target, link, 'file');
            await moveHunkAcrossIndex(request);
            const [
                {stdout: indexEntry},
                {stdout: staged},
            ] = await Promise.all([
                exec('git', [
                    '-C',
                    folder,
                    'ls-files',
                    '--stage',
                ]),
                exec('git', [
                    '-C',
                    folder,
                    'show',
                    `:${request.path}`,
                ]),
            ]);
            assert.deepEquals(
                {
                    afterDiscard,
                    mode: indexEntry.split(' ')[0],
                    staged,
                },
                {
                    afterDiscard: ['.git'],
                    mode: '120000',
                    staged: target,
                },
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    (process.platform === 'win32' ? it.skip : it)(
        'stages selected lines from a new executable with its file mode',
        async () => {
            const folder = await createEmptyRepo();
            try {
                const path = 'example.sh';
                const filePath = join(folder, path);
                const contents = '#!/bin/sh\nprintf hello\nprintf done\n';
                await writeFile(filePath, contents);
                await chmod(filePath, 0o755);
                await exec('git', [
                    '-C',
                    folder,
                    'config',
                    'core.filemode',
                    'true',
                ]);

                await moveHunkAcrossIndex({
                    folder,
                    path,
                    oldPath: undefined,
                    side: GitDiffSide.Unstaged,
                    fromOldLine: 0,
                    toOldLine: 0,
                    fromNewLine: 0,
                    toNewLine: 2,
                });
                const [
                    {stdout: indexEntry},
                    {stdout: stagedContents},
                ] = await Promise.all([
                    exec('git', [
                        '-C',
                        folder,
                        'ls-files',
                        '--stage',
                    ]),
                    exec('git', [
                        '-C',
                        folder,
                        'show',
                        `:${path}`,
                    ]),
                ]);
                assert.deepEquals(
                    {
                        mode: indexEntry.split(' ')[0],
                        staged: stagedContents,
                        working: await readFile(filePath, 'utf8'),
                    },
                    {
                        mode: '100755',
                        staged: '#!/bin/sh\nprintf hello\n',
                        working: contents,
                    },
                );
            } finally {
                await rm(folder, {
                    force: true,
                    recursive: true,
                });
            }
        },
    );

    it('unstages a deletion with the committed executable mode', async () => {
        const {folder, filePath} = await createRepo('check [draft].txt', {
            executable: true,
        });
        try {
            const path = basename(filePath);
            await rm(filePath);
            await setFileStaged({
                folder,
                path,
                side: GitDiffSide.Unstaged,
            });
            await moveHunkAcrossIndex({
                folder,
                path,
                oldPath: undefined,
                side: GitDiffSide.Staged,
                fromOldLine: 0,
                toOldLine: committedLines.length,
                fromNewLine: 0,
                toNewLine: 0,
            });
            const {stdout} = await exec('git', [
                '-C',
                folder,
                'ls-files',
                '--stage',
            ]);
            assert.strictEquals(stdout.split(' ')[0], '100755');
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('unstages selected lines from a new file', async () => {
        const folder = await createEmptyRepo();
        try {
            const path = 'file.txt';
            const filePath = join(folder, path);
            const contents = 'first line\nselected line\nremaining line\n';
            await writeFile(filePath, contents);
            await setFileStaged({
                folder,
                path,
                side: GitDiffSide.Unstaged,
            });
            await moveHunkAcrossIndex({
                folder,
                path,
                oldPath: undefined,
                side: GitDiffSide.Staged,
                fromOldLine: 0,
                toOldLine: 0,
                fromNewLine: 1,
                toNewLine: 2,
            });
            const {stdout} = await exec('git', [
                '-C',
                folder,
                'show',
                `:${path}`,
            ]);
            assert.deepEquals(
                {
                    staged: stdout,
                    working: await readFile(filePath, 'utf8'),
                },
                {
                    staged: 'first line\nremaining line\n',
                    working: contents,
                },
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('unstages a hunk beside another staged edit', async () => {
        const {folder, filePath} = await createRepo();
        try {
            const path = basename(filePath);
            await writeTwoEdits(filePath);
            await setFileStaged({
                folder,
                path,
                side: GitDiffSide.Unstaged,
            });
            const workingContents = await readFile(filePath, 'utf8');
            await startPerfTrace(async ({spans}) => {
                await moveHunkAcrossIndex({
                    folder,
                    path,
                    oldPath: undefined,
                    side: GitDiffSide.Staged,
                    fromOldLine: 1,
                    toOldLine: 2,
                    fromNewLine: 1,
                    toNewLine: 2,
                });
                assert.isLengthExactly(
                    spans.filter(({name}) => name === 'git cat-file' || name === 'git ls-files'),
                    0,
                );
            });
            const {stdout} = await exec('git', [
                '-C',
                folder,
                'show',
                `:${path}`,
            ]);
            assert.deepEquals(
                {
                    staged: stdout,
                    working: await readFile(filePath, 'utf8'),
                },
                {
                    staged: `${committedLines.toSpliced(3, 1, 'FOUR').join('\n')}\n`,
                    working: workingContents,
                },
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('stages an empty file as an edit', async () => {
        const {folder, filePath} = await createRepo();
        try {
            const path = basename(filePath);
            await writeFile(filePath, '');
            await moveHunkAcrossIndex({
                folder,
                path,
                oldPath: undefined,
                side: GitDiffSide.Unstaged,
                fromOldLine: 0,
                toOldLine: committedLines.length,
                fromNewLine: 0,
                toNewLine: 0,
            });
            const {stdout} = await exec('git', [
                '-C',
                folder,
                'show',
                `:${path}`,
            ]);
            assert.strictEquals(stdout, '');
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });
});

describe(discardHunkChanges.name, () => {
    it('discards a hunk in a file with a literal name', async () => {
        const path = process.platform === 'win32' ? 'café notes.txt' : '0:café notes\tpart two.txt';
        const {folder, filePath} = await createRepo(path);
        try {
            await writeTwoEdits(filePath);
            await discardHunkChanges({
                folder,
                path,
                oldPath: undefined,
                side: GitDiffSide.Unstaged,
                fromOldLine: 1,
                toOldLine: 2,
                fromNewLine: 1,
                toNewLine: 2,
            });
            assert.strictEquals(
                await readFile(filePath, 'utf8'),
                `${committedLines.toSpliced(3, 1, 'FOUR').join('\n')}\n`,
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('reverts one unstaged hunk and leaves the other alone', async () => {
        const {folder, filePath} = await createRepo();
        try {
            await writeTwoEdits(filePath);
            await discardHunkChanges({
                folder,
                path: 'file.txt',
                oldPath: undefined,
                side: GitDiffSide.Unstaged,
                fromOldLine: 1,
                toOldLine: 2,
                fromNewLine: 1,
                toNewLine: 2,
            });
            assert.strictEquals(
                await readFile(filePath, 'utf8'),
                [
                    'one',
                    'two',
                    'three',
                    'FOUR',
                    'five',
                    '',
                ].join('\n'),
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('takes a staged hunk out of the index and the working tree together', async () => {
        const {folder, filePath} = await createRepo();
        try {
            await writeTwoEdits(filePath);
            await exec('git', [
                '-C',
                folder,
                'add',
                'file.txt',
            ]);
            await discardHunkChanges({
                folder,
                path: 'file.txt',
                oldPath: undefined,
                side: GitDiffSide.Staged,
                fromOldLine: 1,
                toOldLine: 2,
                fromNewLine: 1,
                toNewLine: 2,
            });
            const {stdout} = await exec('git', [
                '-C',
                folder,
                'show',
                ':file.txt',
            ]);
            const expected = [
                'one',
                'two',
                'three',
                'FOUR',
                'five',
                '',
            ].join('\n');
            assert.deepEquals(
                {
                    index: stdout,
                    worktree: await readFile(filePath, 'utf8'),
                },
                {
                    index: expected,
                    worktree: expected,
                },
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });
});

/** Two real 1x1 PNGs, transparent and red, so the two sides differ in bytes as well as in pixels. */
const transparentPngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=';
const redPngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';

describe(getDiffFileContents.name, () => {
    it('reads a changed symbolic link before and after its target disappears', async () => {
        const folder = await createEmptyRepo();
        try {
            const request = {
                folder,
                path: 'link.txt',
                side: GitDiffSide.Unstaged,
                allowLarge: false,
            };
            const link = join(folder, request.path);
            const originalTarget = 'original.txt';
            const nextTarget = 'replacement.txt';
            await symlink(originalTarget, link, 'file');
            await exec('git', [
                '-C',
                folder,
                'add',
                '--',
                request.path,
            ]);

            await rm(link);
            await writeFile(join(folder, nextTarget), 'Replacement file contents.');
            await symlink(nextTarget, link, 'file');
            const bounded = await getDiffFileContents(request);

            await rm(join(folder, nextTarget));
            const dangling = await getDiffFileContents({
                ...request,
                allowLarge: true,
            });
            const expected = {
                oldContent: originalTarget,
                newContent: nextTarget,
                isImage: false,
                tooLargeOrBinary: false,
                canShowAnyway: false,
            };
            assert.deepEquals(
                [
                    bounded,
                    dangling,
                ],
                [
                    expected,
                    expected,
                ],
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('detects a working file one byte above the preview limit and can read it in full', async () => {
        const folder = await createEmptyRepo();
        try {
            const request = {
                folder,
                path: 'large.txt',
                side: GitDiffSide.Unstaged,
                allowLarge: false,
            };
            const path = join(folder, request.path);
            await writeFile(path, 'x'.repeat(maxDiffFileBytes));
            const atLimit = await getDiffFileContents(request);
            await appendFile(path, 'y');
            const withheld = await getDiffFileContents(request);
            const shown = await getDiffFileContents({
                ...request,
                allowLarge: true,
            });

            assert.deepEquals(
                selectFrom(
                    {
                        atLimitLength: atLimit.newContent.length,
                        withheld,
                        shownLength: shown.newContent.length,
                        lastCharacter: shown.newContent.at(-1),
                    },
                    {
                        atLimitLength: true,
                        withheld: {
                            newContent: true,
                            canShowAnyway: true,
                        },
                        shownLength: true,
                        lastCharacter: true,
                    },
                ),
                {
                    atLimitLength: maxDiffFileBytes,
                    withheld: {
                        newContent: '',
                        canShowAnyway: true,
                    },
                    shownLength: maxDiffFileBytes + 1,
                    lastCharacter: 'y',
                },
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('counts the empty line after a final newline toward the line limit', async () => {
        const folder = await createEmptyRepo();
        try {
            const request = {
                folder,
                path: 'many-lines.txt',
                side: GitDiffSide.Unstaged,
                allowLarge: false,
            };
            const content = 'Line.\n'.repeat(maxDiffFileLines - 1);
            const path = join(folder, request.path);
            await writeFile(path, content);
            const withinLimit = await getDiffFileContents(request);
            await writeFile(path, `${content}\n`);
            const aboveLimit = await getDiffFileContents(request);
            const renderFlags = {
                tooLargeOrBinary: true,
                canShowAnyway: true,
            } as const;
            assert.deepEquals(
                selectFrom(
                    {
                        withinLimit,
                        aboveLimit,
                    },
                    {
                        withinLimit: renderFlags,
                        aboveLimit: renderFlags,
                    },
                ),
                {
                    withinLimit: {
                        tooLargeOrBinary: false,
                        canShowAnyway: false,
                    },
                    aboveLimit: {
                        tooLargeOrBinary: true,
                        canShowAnyway: true,
                    },
                },
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('shows a placeholder when a staged file exceeds the Git read limit', async () => {
        const folder = await createEmptyRepo();
        const path = 'oversized.txt';
        try {
            await writeFile(join(folder, path), Buffer.alloc(maxDiffFileBytes * 5, 'x'));
            await exec('git', [
                '-C',
                folder,
                'add',
                path,
            ]);

            const request = {
                folder,
                path,
                side: GitDiffSide.Staged,
            };
            assert.deepEquals(
                await getDiffFileContents({
                    ...request,
                    allowLarge: false,
                }),
                {
                    oldContent: '',
                    newContent: '',
                    isImage: false,
                    tooLargeOrBinary: true,
                    canShowAnyway: false,
                },
            );
            await assert.throws(
                getDiffFileContents({
                    ...request,
                    allowLarge: true,
                }),
                {
                    matchMessage: "Git output exceeded the Diff pane's size limit.",
                },
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('withholds a staged binary beyond the Git read limit', async () => {
        const folder = await createEmptyRepo();
        const path = 'oversized.bin';
        try {
            await writeFile(join(folder, path), Buffer.alloc(maxDiffFileBytes * 5));
            await exec('git', [
                '-C',
                folder,
                'add',
                path,
            ]);

            assert.deepEquals(
                await getDiffFileContents({
                    folder,
                    path,
                    side: GitDiffSide.Staged,
                    allowLarge: true,
                }),
                {
                    oldContent: '',
                    newContent: '',
                    isImage: false,
                    tooLargeOrBinary: true,
                    canShowAnyway: false,
                },
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('returns both sides of staged and unstaged images as data URLs', async () => {
        const {folder} = await createRepo();
        try {
            const imagePath = join(folder, 'icon.png');
            await writeFile(imagePath, Buffer.from(transparentPngBase64, 'base64'));
            await exec('git', [
                '-C',
                folder,
                'add',
                'icon.png',
            ]);
            await exec('git', [
                '-C',
                folder,
                'commit',
                '-m',
                'add icon',
            ]);
            await writeFile(imagePath, Buffer.from(redPngBase64, 'base64'));

            const request = {
                folder,
                path: 'icon.png',
                allowLarge: false,
            };
            const unstaged = await getDiffFileContents({
                ...request,
                side: GitDiffSide.Unstaged,
            });
            assert.deepEquals(unstaged, {
                oldContent: '',
                newContent: '',
                isImage: true,
                oldImage: `data:image/png;base64,${transparentPngBase64}`,
                newImage: `data:image/png;base64,${redPngBase64}`,
                tooLargeOrBinary: false,
                canShowAnyway: false,
            });
            await exec('git', [
                '-C',
                folder,
                'add',
                request.path,
            ]);
            assert.deepEquals(
                await getDiffFileContents({
                    ...request,
                    side: GitDiffSide.Staged,
                }),
                unstaged,
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('withholds a pdf whose bytes contain no NUL', async () => {
        const {folder} = await createRepo();
        try {
            await writeFile(
                join(folder, 'report.pdf'),
                [
                    '%PDF-1.7',
                    '1 0 obj',
                    '<< /Type /Catalog >>',
                    'endobj',
                    '',
                ].join('\n'),
            );

            assert.deepEquals(
                await getDiffFileContents({
                    folder,
                    path: 'report.pdf',
                    oldPath: undefined,
                    side: GitDiffSide.Unstaged,
                    allowLarge: false,
                }),
                {
                    oldContent: '',
                    newContent: '',
                    isImage: false,
                    tooLargeOrBinary: true,
                    canShowAnyway: false,
                },
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('leaves the missing side of an untracked image undefined', async () => {
        const {folder} = await createRepo();
        try {
            await writeFile(join(folder, 'added.png'), Buffer.from(transparentPngBase64, 'base64'));

            assert.deepEquals(
                await getDiffFileContents({
                    folder,
                    path: 'added.png',
                    oldPath: undefined,
                    side: GitDiffSide.Unstaged,
                    allowLarge: false,
                }),
                {
                    oldContent: '',
                    newContent: '',
                    isImage: true,
                    oldImage: undefined,
                    newImage: `data:image/png;base64,${transparentPngBase64}`,
                    tooLargeOrBinary: false,
                    canShowAnyway: false,
                },
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });
});

describe(getPullRequestStatus.name, () => {
    it('reuses a pinned diff with an empty blob and retries one with a missing blob', async () => {
        const {folder, filePath} = await createRepo();
        try {
            await exec('git', [
                '-C',
                folder,
                'switch',
                '--create',
                'feature',
            ]);
            await writeFile(filePath, '');
            await exec('git', [
                '-C',
                folder,
                'commit',
                '--all',
                '-m',
                'empty the file',
            ]);

            const status = await getPullRequestStatus({
                folder,
                baseBranch: 'main',
            });
            const [file] = status.pullRequest;
            assert.isDefined(file);
            const request = {
                folder,
                path: file.path,
                side: GitDiffSide.PullRequest,
                baseCommit: status.pullRequestBase,
                headCommit: status.pullRequestHead,
                allowLarge: false,
            };
            const missingRequest = {
                ...request,
                headCommit: '0'.repeat(40),
            };
            const [
                empty,
                missing,
            ] = await Promise.all([
                getDiffFileContents(request),
                getDiffFileContents(missingRequest),
            ]);
            assert.deepEquals(
                {
                    emptyText: empty.newContent,
                    missingText: missing.newContent,
                    reuseEmpty: hasCompleteCommittedDiff(request, file, empty),
                    reuseMissing: hasCompleteCommittedDiff(missingRequest, file, missing),
                },
                {
                    emptyText: '',
                    missingText: '',
                    reuseEmpty: true,
                    reuseMissing: false,
                },
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('reads the listed PR diff even after the head changes', async () => {
        const {folder, filePath} = await createRepo();
        try {
            await exec('git', [
                '-C',
                folder,
                'switch',
                '--create',
                'feature',
            ]);
            await writeFile(filePath, `${committedLines.join('\n')}\nsix\n`);
            await exec('git', [
                '-C',
                folder,
                'commit',
                '--all',
                '-m',
                'add a line',
            ]);
            /** Uncommitted work belongs to the source diff, not the PR's. */
            await writeFile(join(folder, 'draft.txt'), 'draft\n');

            const status = await getPullRequestStatus({
                folder,
                baseBranch: 'main',
            });
            assert.deepEquals(status.pullRequest, [
                {
                    path: 'file.txt',
                    oldPath: undefined,
                    change: GitFileChange.Modified,
                    insertions: 1,
                    deletions: 0,
                },
            ]);
            await writeFile(filePath, 'A later revision.\n');
            await exec('git', [
                '-C',
                folder,
                'commit',
                '--all',
                '-m',
                'change the file again',
            ]);
            const contents = await getDiffFileContents({
                folder,
                path: 'file.txt',
                oldPath: undefined,
                side: GitDiffSide.PullRequest,
                baseCommit: status.pullRequestBase,
                headCommit: status.pullRequestHead,
                allowLarge: false,
            });
            assert.deepEquals(
                [
                    contents.oldContent,
                    contents.newContent,
                ],
                [
                    `${committedLines.join('\n')}\n`,
                    `${committedLines.join('\n')}\nsix\n`,
                ],
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('counts only the edited lines when a PR renames a file', async () => {
        const {folder} = await createRepo();
        const renamedPath = 'renamed.txt';
        try {
            await exec('git', [
                '-C',
                folder,
                'switch',
                '--create',
                'feature',
            ]);
            await exec('git', [
                '-C',
                folder,
                'mv',
                'file.txt',
                renamedPath,
            ]);
            await writeFile(
                join(folder, renamedPath),
                [
                    ...committedLines.slice(0, -1),
                    'FIVE',
                    '',
                ].join('\n'),
            );
            await exec('git', [
                '-C',
                folder,
                'commit',
                '--all',
                '-m',
                'Rename and edit the file',
            ]);

            const status = await startPerfTrace(async (trace) => {
                const status = await getPullRequestStatus({
                    folder,
                    baseBranch: 'main',
                });
                assert.isLengthExactly(
                    trace.spans.filter(({name}) => name.startsWith('git diff')),
                    1,
                );
                return status;
            });
            assert.deepEquals(status.pullRequest, [
                {
                    path: renamedPath,
                    oldPath: 'file.txt',
                    change: GitFileChange.Renamed,
                    insertions: 1,
                    deletions: 1,
                },
            ]);
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('recovers PR line counts when a missing blob becomes available', async () => {
        const {folder, filePath} = await createRepo();
        try {
            await exec('git', [
                '-C',
                folder,
                'switch',
                '--create',
                'feature',
            ]);
            await appendFile(filePath, 'six\n');
            await exec('git', [
                '-C',
                folder,
                'commit',
                '--all',
                '-m',
                'add a line',
            ]);
            const path = basename(filePath);
            const objectId = (
                await exec('git', [
                    '-C',
                    folder,
                    'rev-parse',
                    `HEAD:${path}`,
                ])
            ).stdout.trim();
            const objectPath = join(
                folder,
                '.git',
                'objects',
                objectId.slice(0, 2),
                objectId.slice(2),
            );
            const objectBytes = await readFile(objectPath);
            await rm(objectPath);
            const comparison = {
                folder,
                baseBranch: 'main',
            };
            const incomplete = await getPullRequestStatus(comparison);
            await writeFile(objectPath, objectBytes);
            const complete = await getPullRequestStatus(comparison);
            const changedFile = {
                path,
                oldPath: undefined,
                change: GitFileChange.Modified,
                deletions: 0,
            };
            assert.deepEquals(
                {
                    incomplete: incomplete.pullRequest,
                    complete: complete.pullRequest,
                    sameCommits:
                        incomplete.pullRequestBase === complete.pullRequestBase &&
                        incomplete.pullRequestHead === complete.pullRequestHead,
                },
                {
                    incomplete: [
                        {
                            ...changedFile,
                            insertions: 0,
                        },
                    ],
                    complete: [
                        {
                            ...changedFile,
                            insertions: 1,
                        },
                    ],
                    sameCommits: true,
                },
            );
            await startPerfTrace(async ({spans}) => {
                assert.deepEquals(await getPullRequestStatus(comparison), complete);
                assert.isLengthExactly(
                    spans.filter(({name}) => name.startsWith('git diff')),
                    0,
                );
            });
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('reads again once the head or remote base moves', async () => {
        const {folder} = await createRepo();
        try {
            await exec('git', [
                '-C',
                folder,
                'switch',
                '--create',
                'feature',
            ]);
            const before = await getPullRequestStatus({
                folder,
                baseBranch: 'main',
            });
            await writeFile(join(folder, 'added.txt'), 'added\n');
            await exec('git', [
                '-C',
                folder,
                'add',
                'added.txt',
            ]);
            await exec('git', [
                '-C',
                folder,
                'commit',
                '-m',
                'add a file',
            ]);
            const after = await getPullRequestStatus({
                folder,
                baseBranch: 'main',
            });
            await exec('git', [
                '-C',
                folder,
                'update-ref',
                'refs/remotes/origin/main',
                'HEAD',
            ]);
            const afterBaseMoves = await getPullRequestStatus({
                folder,
                baseBranch: 'main',
            });
            assert.deepEquals(
                [
                    before.pullRequest,
                    after.pullRequest,
                    afterBaseMoves.pullRequest,
                ],
                [
                    [],
                    [
                        {
                            path: 'added.txt',
                            oldPath: undefined,
                            change: GitFileChange.Added,
                            insertions: 1,
                            deletions: 0,
                        },
                    ],
                    [],
                ],
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('retains recent completed PR comparisons when the cache fills', async () => {
        const {folder, filePath} = await createRepo();
        try {
            await appendFile(filePath, 'six\n');
            await exec('git', [
                '-C',
                folder,
                'commit',
                '--all',
                '-m',
                'add a line',
            ]);

            const recent = {
                folder,
                baseBranch: 'recent-base',
            };
            const older = {
                folder,
                baseBranch: 'older-base',
            };
            const fillerBranches = createArray(62, (index) => `base-${index}`);
            const overflowBranch = 'overflow';
            await runCommand(
                'git',
                [
                    'update-ref',
                    '--stdin',
                ],
                {
                    cwd: folder,
                    stdin: [
                        `create refs/heads/${recent.baseBranch} HEAD^\n`,
                        `create refs/heads/${older.baseBranch} HEAD^\n`,
                        ...fillerBranches.map((branch) => `create refs/heads/${branch} HEAD\n`),
                        `create refs/heads/${overflowBranch} HEAD\n`,
                    ].join(''),
                    timeout: gitTimeout,
                },
            );
            const expected = await getPullRequestStatus(recent);
            await getPullRequestStatus(older);
            await awaitedForEach(fillerBranches, async (baseBranch) => {
                await getPullRequestStatus({
                    folder,
                    baseBranch,
                });
            });
            await getPullRequestStatus(recent);
            await getPullRequestStatus({
                folder,
                baseBranch: overflowBranch,
            });

            await startPerfTrace(async ({spans}) => {
                assert.deepEquals(await getPullRequestStatus(recent), expected);
                assert.isEmpty(spans.filter(({name}) => name.startsWith('git diff')));
                assert.deepEquals(await getPullRequestStatus(older), expected);
                assert.isLengthExactly(
                    spans.filter(({name}) => name.startsWith('git diff')),
                    1,
                );
            });
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('diffs a given head branch against the base branch even when HEAD is elsewhere', async () => {
        const {folder, filePath} = await createRepo();
        try {
            await exec('git', [
                '-C',
                folder,
                'switch',
                '--create',
                'feature',
            ]);
            await writeFile(filePath, `${committedLines.join('\n')}\nfrom-feature\n`);
            await exec('git', [
                '-C',
                folder,
                'commit',
                '--all',
                '-m',
                'feature commit',
            ]);
            const localFeatureHead = (
                await exec('git', [
                    '-C',
                    folder,
                    'rev-parse',
                    'HEAD',
                ])
            ).stdout.trim();
            await writeFile(filePath, `${committedLines.join('\n')}\nfrom-origin-feature\n`);
            await exec('git', [
                '-C',
                folder,
                'commit',
                '--all',
                '-m',
                'origin feature commit',
            ]);
            const remoteFeatureHead = (
                await exec('git', [
                    '-C',
                    folder,
                    'rev-parse',
                    'HEAD',
                ])
            ).stdout.trim();
            await exec('git', [
                '-C',
                folder,
                'update-ref',
                'refs/remotes/origin/feature',
                remoteFeatureHead,
            ]);
            /** Put HEAD back on main, as a review branch sits at the base commit. */
            await exec('git', [
                '-C',
                folder,
                'switch',
                'main',
            ]);
            await exec('git', [
                '-C',
                folder,
                'branch',
                '--force',
                'feature',
                localFeatureHead,
            ]);

            const status = await getPullRequestStatus({
                folder,
                baseBranch: 'main',
                headBranch: 'feature',
            });
            const [file] = status.pullRequest;
            assert.isDefined(file);
            const content = await getDiffFileContents({
                folder,
                path: file.path,
                side: GitDiffSide.PullRequest,
                baseCommit: status.pullRequestBase,
                headCommit: status.pullRequestHead,
                allowLarge: false,
            });
            assert.deepEquals(
                {
                    headCommit: status.pullRequestHead,
                    newContent: content.newContent,
                },
                {
                    headCommit: remoteFeatureHead,
                    newContent: `${committedLines.join('\n')}\nfrom-origin-feature\n`,
                },
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });

    it('rejects a missing or invalid base or head branch', async () => {
        const {folder} = await createRepo();
        try {
            await assert.throws(
                getPullRequestStatus({
                    folder,
                    baseBranch: 'missing',
                }),
            );
            await assert.throws(
                getPullRequestStatus({
                    folder,
                    baseBranch: 'missing\nHEAD',
                }),
            );
            await assert.throws(
                getPullRequestStatus({
                    folder,
                    baseBranch: 'main',
                    headBranch: 'missing',
                }),
            );
            await assert.throws(
                getPullRequestStatus({
                    folder,
                    baseBranch: 'main',
                    headBranch: 'missing\nHEAD',
                }),
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });
});
