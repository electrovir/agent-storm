import {type PullRequestRef} from '@agent-storm/common';
import {reviewClient} from './review-client.js';

/**
 * Reads a folder's trust with `readFolderTrust`, then, for a PR's review folder that reads as
 * untrusted, reads the PR's trust too. A review folder reads as untrusted until its review records
 * the PR's author, which reading the PR's trust does, so once the PR's source and author are both
 * trusted the folder's trust is read again instead of asking the user about a PR they already
 * trusted.
 */
export async function readReviewFolderTrust<
    const FolderTrust extends Readonly<{
        trustedFolder?: string | undefined;
        reviewPullRequest?: Readonly<PullRequestRef> | undefined;
    }>,
>({
    folder,
    readFolderTrust,
}: Readonly<{
    folder: string;
    readFolderTrust: () => Promise<FolderTrust>;
}>): Promise<FolderTrust> {
    const folderTrust = await readFolderTrust();
    if (folderTrust.trustedFolder || !folderTrust.reviewPullRequest) {
        return folderTrust;
    }
    const reviewTrust = await reviewClient
        .call('readReviewTrust', {
            owner: folderTrust.reviewPullRequest.owner,
            repoName: folderTrust.reviewPullRequest.repoName,
            number: folderTrust.reviewPullRequest.number,
            folder,
        })
        /** The trust prompt shows the error. */
        .catch(() => undefined);
    return reviewTrust?.isSourceTrusted && reviewTrust.isAuthorTrusted
        ? await readFolderTrust()
        : folderTrust;
}
