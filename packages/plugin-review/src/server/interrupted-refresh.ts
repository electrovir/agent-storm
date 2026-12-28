import {gitTimeout, runCommand, tryGit} from 'agent-storm-util';

/**
 * Detaches the HEAD of an aborted review's copy when it has no uncommitted changes, so the next
 * start can refresh it. The review branch keeps its reviewed commits. Does nothing when `folder`
 * has uncommitted changes, which could be review comments, or isn't a checkout.
 */
export async function detachInterruptedReview(folder: string) {
    /**
     * `manual-review` clears the working tree and rebases before it puts the PR's code back. When
     * Agent Storm quits in between, the copy no longer matches the PR head recorded for it, which
     * `manual-review` takes for comments that were never posted, but only while the review branch
     * is checked out.
     */
    const uncommittedChanges = await tryGit(folder, [
        'status',
        '--porcelain',
    ]);
    if (uncommittedChanges == undefined || uncommittedChanges.trim()) {
        return;
    }
    await runCommand(
        'git',
        [
            'checkout',
            '--quiet',
            '--detach',
        ],
        {
            cwd: folder,
            timeout: gitTimeout,
        },
    );
}
