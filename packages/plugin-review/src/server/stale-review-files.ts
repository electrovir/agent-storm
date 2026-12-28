// cspell:word pathspecs

import {gitTimeout, runCommand, tryGit} from 'agent-storm-util';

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
    const [
        reviewedFiles,
        committedFiles,
        changedFiles,
    ] = await Promise.all([
        tryGit(folder, [
            'diff',
            '--name-only',
            '-z',
            '--no-renames',
            `${headSha}...HEAD`,
        ]),
        tryGit(folder, [
            'log',
            '--format=',
            '--name-only',
            '-z',
            '--no-renames',
            `HEAD..${headSha}`,
        ]),
        /** `git log` lists no files for merge commits, so edits made in one only show up here. */
        tryGit(folder, [
            'diff',
            '--name-only',
            '-z',
            '--no-renames',
            `HEAD...${headSha}`,
        ]),
    ]);
    if (reviewedFiles == undefined || committedFiles == undefined || changedFiles == undefined) {
        return [];
    }
    const pullRequestPaths = [
        ...committedFiles.split('\0'),
        ...changedFiles.split('\0'),
    ];
    return reviewedFiles.split('\0').filter((path) => {
        return !!path && !pullRequestPaths.includes(path);
    });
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
