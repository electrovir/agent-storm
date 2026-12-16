import {tryGit} from 'agent-storm-util';

/**
 * The files the review branch changes that no commit of the PR at `headSha` touches, each of which
 * the review's diff shows as a change to read. A refresh after the base branch is force-pushed can
 * replay the old base's commits onto the review branch, which leaves base-branch changes here. A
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
        pullRequestFiles,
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
    ]);
    if (reviewedFiles == undefined || pullRequestFiles == undefined) {
        return [];
    }
    const pullRequestPaths = pullRequestFiles.split('\0');
    return reviewedFiles.split('\0').filter((path) => {
        return !!path && !pullRequestPaths.includes(path);
    });
}
