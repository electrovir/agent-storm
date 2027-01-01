// cspell:word pathspecs

import {
    createNulRecordReader,
    gitTimeout,
    hasErrorCode,
    readFolderGitEnv,
    runCommand,
} from 'agent-storm-util';
import {stat} from 'node:fs/promises';

function findUntouchedPaths(output: string, paths: ReadonlyArray<string>) {
    const remaining = new Set(paths);
    const readPath = createNulRecordReader(output);
    while (remaining.size) {
        const path = readPath();
        if (path == undefined) {
            break;
        }
        remaining.delete(path);
    }
    return remaining.size ? paths.filter((path) => remaining.has(path)) : [];
}

/**
 * The files the review branch changes that no commit of the PR at `headSha` touches, each of which
 * the review's diff shows as a change to read. A refresh after the base branch is force-pushed can
 * replay the old base's commits onto the review branch, which leaves base-branch changes here. When
 * the PR renames or drops a file already committed as reviewed, the old file is left here too. A
 * file the PR changed and then reverted isn't one, since the PR's commits still touch it. Empty
 * when git can't compare them.
 */
export async function findStaleReviewFiles({
    folder,
    headSha,
}: Readonly<{
    folder: string;
    headSha: string;
}>) {
    const isMissingDirectory = await stat(folder).then(
        (stats) => !stats.isDirectory(),
        (error: unknown) => hasErrorCode(error, 'ENOENT') || hasErrorCode(error, 'ENOTDIR'),
    );
    if (isMissingDirectory) {
        return [];
    }
    const gitOptions = {
        cwd: folder,
        env: await readFolderGitEnv(folder),
        timeout: gitTimeout,
    };

    async function readGitOutput(args: ReadonlyArray<string>) {
        const result = await runCommand('git', [...args], gitOptions).catch(() => undefined);
        return result?.stdout;
    }

    const [
        reviewedFiles,
        changedFiles,
    ] = await Promise.all(
        [
            `${headSha}...HEAD`,
            /** `git log` lists no files for merge commits, so edits made in one only show up here. */
            `HEAD...${headSha}`,
        ].map(async (range) => {
            return await readGitOutput([
                'diff',
                '--name-only',
                '-z',
                '--no-renames',
                range,
            ]);
        }),
    );
    if (!reviewedFiles || changedFiles == undefined) {
        return [];
    }
    const reviewedPaths = reviewedFiles.split('\0').filter(Boolean);
    const possiblyStale = findUntouchedPaths(changedFiles, reviewedPaths);
    if (!possiblyStale.length) {
        return possiblyStale;
    }
    const committedFiles = await readGitOutput([
        'log',
        '--format=',
        '--name-only',
        '-z',
        '--no-renames',
        `HEAD..${headSha}`,
    ]);
    if (committedFiles == undefined) {
        return [];
    }
    return findUntouchedPaths(committedFiles, possiblyStale);
}

/**
 * Commits the PR's version of every stale file onto the review branch, which takes them out of the
 * review's diff and keeps everything else already read. Nothing may be staged in `folder`.
 */
export async function dropStaleReviewFiles(
    params: Readonly<{
        folder: string;
        headSha: string;
    }>,
) {
    const staleFiles = await findStaleReviewFiles(params);
    if (!staleFiles.length) {
        return;
    }
    const options = {
        cwd: params.folder,
        timeout: gitTimeout,
    };
    await runCommand(
        'git',
        [
            '--literal-pathspecs',
            'reset',
            '--quiet',
            params.headSha,
            '--',
            ...staleFiles,
        ],
        options,
    );
    await runCommand(
        'git',
        [
            /** The repo's hooks could be the PR's own scripts, or reject the commit. */
            '-c',
            'core.hooksPath=/dev/null',
            'commit',
            '--quiet',
            '-m',
            "Drop files the PR doesn't change",
        ],
        options,
    );
}
