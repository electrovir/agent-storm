import {toReviewPrPaths, type ReviewQueuePr} from '@agent-storm/common';
import {type PluginServerHost} from '@agent-storm/core/server';
import {extractErrorMessage, log, type SelectFrom} from '@augment-vir/common';
import {ReviewNotificationName, reviewNotificationTypes} from '../notification-types.js';
import {listenToReviewQueue} from './github-review-queue.js';

async function readRepoFolders(
    host: Readonly<SelectFrom<PluginServerHost, {listFolders: true; getRepoSlug: true}>>,
) {
    const folders = await host.listFolders();
    async function readRepoFolder(path: string) {
        return {
            path,
            slug: await host.getRepoSlug(path),
        };
    }
    return await Promise.all(
        folders.reduce<ReturnType<typeof readRepoFolder>[]>((reads, {path, parentRepoPath}) => {
            if (!parentRepoPath) {
                reads.push(readRepoFolder(path));
            }
            return reads;
        }, []),
    );
}

/**
 * Notifies of each PR that starts waiting on the viewer's review. The list's first update after
 * start only sets what counts as already seen.
 */
export function startReviewNotifications(host: Readonly<PluginServerHost>) {
    const notifierState: {
        seenUrls: ReadonlySet<string> | undefined;
    } = {
        seenUrls: undefined,
    };
    return listenToReviewQueue(async (pullRequests) => {
        const seenUrls = notifierState.seenUrls;
        const latestUrls = new Set<string>();
        const newRequests: Readonly<ReviewQueuePr>[] = [];
        pullRequests.forEach((pr) => {
            if (pr.isAwaitingViewerReview && !pr.isViewerAuthor && !pr.isDraft) {
                latestUrls.add(pr.url);
                if (seenUrls && !seenUrls.has(pr.url)) {
                    newRequests.push(pr);
                }
            }
        });
        if (!seenUrls || !newRequests.length) {
            notifierState.seenUrls = latestUrls;
            return;
        }
        const repoFolders = await readRepoFolders(host).catch((error: unknown) => {
            log.warning(
                `Could not read folders for review notifications. ${extractErrorMessage(error)}`,
            );
            return undefined;
        });
        notifierState.seenUrls = repoFolders
            ? latestUrls
            : new Set([...latestUrls].filter((url) => seenUrls.has(url)));
        if (!repoFolders) {
            return;
        }
        const repoFoldersBySlug = Map.groupBy(repoFolders, ({slug}) => {
            return slug ? `${slug.owner}/${slug.name}`.toLowerCase() : undefined;
        });
        await Promise.all(
            newRequests.map(async (pr) => {
                try {
                    const matchingFolders = repoFoldersBySlug.get(
                        `${pr.owner}/${pr.repoName}`.toLowerCase(),
                    );
                    const repoFolder =
                        (matchingFolders &&
                            matchingFolders.length > 1 &&
                            matchingFolders.find(({slug}) => {
                                return slug?.owner === pr.owner && slug.name === pr.repoName;
                            })) ||
                        matchingFolders?.[0];
                    await host.notify({
                        type: reviewNotificationTypes[ReviewNotificationName.NewReviewRequest],
                        title: pr.title,
                        body: [
                            `${pr.owner}/${pr.repoName}#${pr.number}`,
                            pr.author ? `by ${pr.author}` : '',
                        ]
                            .filter(Boolean)
                            .join(' '),
                        paths: toReviewPrPaths({
                            owner: pr.owner,
                            repoName: pr.repoName,
                            number: String(pr.number),
                        }),
                        folder: repoFolder?.path,
                    });
                } catch (error) {
                    log.warning(
                        `Notifying of review request ${pr.url} failed: ${extractErrorMessage(error)}`,
                    );
                }
            }),
        );
    });
}
