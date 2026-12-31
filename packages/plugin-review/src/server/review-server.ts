import {
    buildExportsKey,
    ManualReviewStatus,
    ThreadOrigin,
    type ReviewTrustKind,
} from '@agent-storm/common';
import {definePluginServer} from '@agent-storm/core/server';
import {assert} from '@augment-vir/assert';
import {pickObjectKeys} from '@augment-vir/common';
import {instanceName, normalizePath, saveReviewTrust, type ReviewTrustKey} from 'agent-storm-util';
import {reviewApi} from '../review-api.js';
import {
    editThreadComment,
    fetchFolderPr,
    postComment,
    restoreFolderPrCache,
    setReaction,
    setThreadResolved,
    startFolderPrCacheReset,
} from './github-pr.js';
import {
    applyManualReviewStatus,
    fetchPrAuthorProfile,
    readPrQueuesIfChanged,
    readReviewPr,
    resolveReviewFolder,
    restoreReviewPrCache,
    stopPrQueues,
} from './github-review-queue.js';
import {
    readManualReviewTrust,
    runManualReview,
    submitManualReview,
} from './manual-review-runner.js';
import {
    isReviewRunning,
    listenToManualReviewState,
    readManualReviewState,
    ReviewBusyError,
} from './manual-review-state.js';
import {startReviewAutoStart} from './review-auto-start.js';
import {addReviewComment, deleteReviewComment, updateReviewComment} from './review-comments.js';
import {readReviewDetails} from './review-explanations.js';
import {findManualReviewCopy, sweepDeletingReviewFolders} from './review-folders.js';
import {readReviewBuild, readReviewHost, setReviewBuild, setReviewHost} from './review-host.js';
import {startReviewNotifications} from './review-notifications.js';
import {readReviewThreads} from './review-threads.js';
import {findReviewedCheckouts} from './reviewed-checkouts.js';
import {findStaleReviewFiles} from './stale-review-files.js';
import {
    getWatchModeInfo,
    getWatchModeReviewNotReadyReason,
    readDefaultBranch,
    setWatchMode,
    startWatchMode,
} from './watch-mode.js';

const ok = {
    ok: true,
} as const;

/** A trust kind added to the util's saved sources must also be added to `ReviewTrustKind`. */
assert.tsType<`${ReviewTrustKind}`>().equals<ReviewTrustKey>();

export default definePluginServer({
    api: reviewApi,
    async start({host, waitForPlugin, dataDir}) {
        setReviewHost(host);
        setReviewBuild(async () => await waitForPlugin(buildExportsKey));

        void sweepDeletingReviewFolders();
        void restoreFolderPrCache(dataDir);
        void restoreReviewPrCache(dataDir);
        const stops = [
            startFolderPrCacheReset(),
            startReviewNotifications(host),
            await startWatchMode(host),
            listenToManualReviewState(async (changedEntries) => {
                /** The Approve and Request Changes buttons hold their status until the post lands. */
                await Promise.all(
                    changedEntries
                        .filter(({entry}) => entry.status === ManualReviewStatus.PostFailed)
                        .map(({entry}) => {
                            return host.holdPrStatus({
                                url: entry.prUrl || '',
                                status: undefined,
                            });
                        }),
                );
            }),
            /**
             * A named instance is a debug copy using the user's own GitHub login, which shouldn't
             * start reviews of the user's real PRs.
             */
            ...(instanceName
                ? []
                : [
                      startReviewAutoStart(),
                  ]),
        ];
        return {
            calls: {
                async setWatchMode(request) {
                    await setWatchMode(request);
                    return ok;
                },
                async holdPrStatus({url, status}) {
                    await host.holdPrStatus({
                        url,
                        status: status || undefined,
                    });
                    return ok;
                },
                async readReviewDetails({folder}) {
                    return await readReviewDetails({
                        folder,
                    });
                },
                async addReviewComment(request) {
                    return {
                        comments: await addReviewComment(request),
                    };
                },
                async updateReviewComment(request) {
                    return {
                        comments: await updateReviewComment(request),
                    };
                },
                async deleteReviewComment(request) {
                    return {
                        comments: await deleteReviewComment(request),
                    };
                },
                async readFolderPr({folder, forceRefresh}) {
                    return {
                        pr: await fetchFolderPr({
                            folder: normalizePath(folder),
                            forceRefresh,
                        }),
                    };
                },
                readPrQueues: readPrQueuesIfChanged,
                async resolveReviewFolder(request) {
                    return await resolveReviewFolder(request);
                },
                async runManualReview({folder, ...request}) {
                    try {
                        await runManualReview({
                            ...request,
                            folder: normalizePath(folder),
                        });
                        return {
                            isAlreadyRunning: false,
                        };
                    } catch (error) {
                        if (error instanceof ReviewBusyError) {
                            return {
                                isAlreadyRunning: true,
                            };
                        }
                        throw error;
                    }
                },
                async submitManualReview({folder, ...request}) {
                    await submitManualReview({
                        ...request,
                        folder: normalizePath(folder),
                    });
                    return ok;
                },
                async readReviewTrust({folder, ...request}) {
                    const trust = await readManualReviewTrust({
                        ...request,
                        folder: normalizePath(folder),
                    });
                    return {
                        ...pickObjectKeys(trust, [
                            'author',
                            'isSourceTrusted',
                            'isAuthorTrusted',
                        ]),
                        authorProfile:
                            trust.isSourceTrusted && trust.isAuthorTrusted
                                ? undefined
                                : /** The profile only decorates the trust prompt. */
                                  await fetchPrAuthorProfile(request).catch(() => undefined),
                    };
                },
                async saveReviewTrust(request) {
                    await saveReviewTrust(request);
                    return ok;
                },
                async readReviewPr(request) {
                    return await readReviewPr(request);
                },
                async findManualReviewCopy(request) {
                    return {
                        folder: await findManualReviewCopy({
                            ...request,
                            folder: normalizePath(request.folder),
                        }),
                    };
                },
                readReviewThreads,
                async readBranchThread(branch) {
                    const [folder] = await findReviewedCheckouts({
                        deps: readReviewHost(),
                        branches: [
                            branch,
                        ],
                    });
                    if (!folder || (await readDefaultBranch(folder)) === branch.branchName) {
                        return {
                            threadId: undefined,
                        };
                    }
                    const thread = await (
                        await readReviewBuild()
                    ).findPluginThread({
                        cwd: folder,
                        origin: ThreadOrigin.User,
                    });
                    return {
                        threadId: thread?.id,
                    };
                },
                async readManualReviewState({statusOnly, ...request}) {
                    const review = await readManualReviewState(request);
                    return {
                        review,
                        isRunning: !!request.url && isReviewRunning(request.url),
                        staleFiles:
                            !statusOnly && review?.folder && review.headSha && !review.isPending
                                ? await findStaleReviewFiles({
                                      folder: review.folder,
                                      headSha: review.headSha,
                                  })
                                : [],
                    };
                },
                async postGitHubComment(request) {
                    await postComment(request);
                    return ok;
                },
                async editGitHubThreadComment(request) {
                    await editThreadComment(request);
                    return ok;
                },
                async setGitHubReaction(request) {
                    await setReaction(request);
                    return ok;
                },
                async setGitHubThreadResolved(request) {
                    await setThreadResolved(request);
                    return ok;
                },
            },
            folderHooks: {
                overridePrStatus({folder, ...params}) {
                    return applyManualReviewStatus({
                        ...params,
                        watchModeNotReadyReason: getWatchModeReviewNotReadyReason(folder),
                    });
                },
                readWatchMode: getWatchModeInfo,
                setWatchMode,
            },
            stop() {
                stops.forEach((stop) => stop());
                stopPrQueues();
                setReviewHost(undefined);
                setReviewBuild(undefined);
            },
        };
    },
});
