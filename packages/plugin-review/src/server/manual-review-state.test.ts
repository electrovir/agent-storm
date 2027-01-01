import {ManualReviewStatus} from '@agent-storm/common';
import {assert, waitUntil} from '@augment-vir/assert';
import {DeferredPromise, wait} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {mkdir, mkdtemp, readFile, rm, utimes, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';

/** The data folder is read when the modules load, so it's set before they're imported. */
const dataDir = mkdtempSync(join(tmpdir(), 'agent-storm-manual-review-state-'));
process.env.AGENT_STORM_DATA_DIR = dataDir;
process.once('exit', () => {
    rmSync(dataDir, {
        recursive: true,
        force: true,
    });
});
const {manualReviewStatePath} = await import('agent-storm-util');
const {
    isReviewRunning,
    listenToManualReviewState,
    readManualReviewEntry,
    readManualReviewStateLookup,
    ReviewBusyError,
    trackReviewRun,
    wasStartInterrupted,
} = await import('./manual-review-state.js');

describe(readManualReviewEntry.name, () => {
    it('reuses a saved entry and reads a same-size edit with the original timestamp', async () => {
        const branch = {
            owner: 'owner',
            repoName: 'repo',
            branchName: 'feature',
        };
        const originalFolder = '/review/first';
        const updatedFolder = '/review/other';
        async function saveEntry(folder: string) {
            await writeFile(
                manualReviewStatePath,
                JSON.stringify({
                    'owner/repo': {
                        feature: {
                            folder,
                            prNumber: 17,
                        },
                    },
                }),
            );
            await utimes(manualReviewStatePath, 1, 1);
        }

        await mkdir(dirname(manualReviewStatePath), {
            recursive: true,
        });
        try {
            await saveEntry(originalFolder);
            const initial = await readManualReviewEntry(branch);
            assert.isDefined(initial);
            assert.strictEquals(
                await readManualReviewEntry({
                    ...branch,
                    owner: 'OWNER',
                }),
                initial,
            );

            await saveEntry(updatedFolder);
            assert.deepEquals(
                {
                    initial: initial.folder,
                    updated: (await readManualReviewEntry(branch))?.folder,
                },
                {
                    initial: originalFolder,
                    updated: updatedFolder,
                },
            );
        } finally {
            await rm(manualReviewStatePath, {
                force: true,
            });
        }
    });
});

describe(readManualReviewStateLookup.name, () => {
    it('ignores reviews of a different PR on the same branch', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'manual-review-state-'));
        const statePath = join(folder, 'state.json');
        const branch = {
            owner: 'owner',
            repoName: 'repo',
            branchName: 'feature',
        };
        const review = {
            status: ManualReviewStatus.Started,
            isPending: false,
            lastUpdatedAt: 123,
            headSha: 'reviewed-head',
            folder: '/review-copy',
        };
        const originalPrUrl = 'https://github.com/owner/repo/pull/17';
        try {
            await writeFile(
                statePath,
                JSON.stringify({
                    'owner/repo': {
                        feature: {
                            ...review,
                            prNumber: 17,
                            prUrl: originalPrUrl,
                        },
                        legacy: review,
                    },
                }),
            );
            const findReview = await readManualReviewStateLookup(statePath);
            assert.deepEquals(
                [
                    findReview({
                        ...branch,
                        number: 17,
                        url: originalPrUrl,
                    }),
                    findReview({
                        ...branch,
                        number: 18,
                    }),
                    findReview({
                        ...branch,
                        url: 'https://github.com/owner/repo/pull/18',
                    }),
                    findReview({
                        ...branch,
                        branchName: 'legacy',
                        number: 18,
                    }),
                ],
                [
                    review,
                    undefined,
                    undefined,
                    review,
                ],
            );
        } finally {
            await rm(folder, {
                recursive: true,
                force: true,
            });
        }
    });

    it('matches an alternate repo spelling for the same PR and exact branch', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'manual-review-state-'));
        const statePath = join(folder, 'state.json');
        const branch = {
            owner: 'owner',
            repoName: 'repo',
            branchName: 'feature',
        };
        const review = {
            status: ManualReviewStatus.Started,
            isPending: true,
            lastUpdatedAt: 456,
            headSha: 'current-head',
            folder: '/review-copy',
        };
        const previousReview = {
            ...review,
            status: ManualReviewStatus.Approved,
            isPending: false,
            lastUpdatedAt: 123,
            headSha: 'previous-head',
        };
        const prUrl = 'https://github.com/Owner/Repo/pull/18';
        const currentEntry = {
            ...review,
            prNumber: 18,
            prUrl,
        };
        try {
            await writeFile(
                statePath,
                JSON.stringify({
                    'owner/repo': {
                        feature: {
                            ...previousReview,
                            prNumber: 17,
                            prUrl: 'https://github.com/Owner/Repo/pull/17',
                        },
                    },
                    'Owner/Repo': {
                        feature: currentEntry,
                        ['__proto__']: currentEntry,
                    },
                }),
            );
            const findReview = await readManualReviewStateLookup(statePath);
            assert.deepEquals(
                [
                    findReview({
                        ...branch,
                        number: 18,
                    }),
                    findReview({
                        ...branch,
                        url: prUrl,
                    }),
                    findReview({
                        ...branch,
                        owner: 'OWNER',
                        number: 18,
                    }),
                    findReview({
                        ...branch,
                        owner: 'OWNER',
                    }),
                    findReview(branch),
                    findReview({
                        ...branch,
                        number: 17,
                    }),
                    findReview({
                        ...branch,
                        number: 19,
                    }),
                    findReview({
                        ...branch,
                        branchName: 'Feature',
                        number: 18,
                    }),
                    findReview({
                        ...branch,
                        repoName: 'other',
                        number: 18,
                    }),
                    findReview({
                        ...branch,
                        branchName: '__proto__',
                        number: 18,
                    }),
                ],
                [
                    review,
                    review,
                    review,
                    undefined,
                    previousReview,
                    previousReview,
                    undefined,
                    undefined,
                    undefined,
                    review,
                ],
            );
        } finally {
            await rm(folder, {
                recursive: true,
                force: true,
            });
        }
    });
});

describe(wasStartInterrupted.name, () => {
    it('only marks a start that never finished, not a review the reviewer aborted', async () => {
        const startedUrl = 'https://github.com/owner/repo/pull/1';
        const abortedUrl = 'https://github.com/owner/repo/pull/2';
        const pendingEntry = {
            isPending: true,
            lastUpdatedAt: 123,
            headSha: 'head',
            folder: dataDir,
        };
        mkdirSync(dirname(manualReviewStatePath), {
            recursive: true,
        });
        writeFileSync(
            manualReviewStatePath,
            JSON.stringify({
                'owner/repo': {
                    started: {
                        ...pendingEntry,
                        status: ManualReviewStatus.Started,
                        prNumber: 1,
                        prUrl: startedUrl,
                    },
                    aborted: {
                        ...pendingEntry,
                        status: ManualReviewStatus.Aborted,
                        prNumber: 2,
                        prUrl: abortedUrl,
                    },
                },
            }),
        );
        const stopListening = listenToManualReviewState(() => {});
        try {
            await waitUntil.isTrue(() => wasStartInterrupted(startedUrl));
            assert.deepEquals(
                [
                    wasStartInterrupted(startedUrl),
                    wasStartInterrupted(abortedUrl),
                ],
                [
                    true,
                    false,
                ],
            );
        } finally {
            stopListening();
        }
    });
});

describe(listenToManualReviewState.name, () => {
    it('aborts a started review once its folder is deleted, with the state file unchanged', async () => {
        const folder = join(dataDir, 'deleted-review-checkout');
        await mkdir(join(folder, '.git'), {
            recursive: true,
        });
        await mkdir(dirname(manualReviewStatePath), {
            recursive: true,
        });
        await writeFile(
            manualReviewStatePath,
            JSON.stringify({
                'owner/repo': {
                    deleted: {
                        isPending: false,
                        lastUpdatedAt: 123,
                        headSha: 'head',
                        folder,
                        status: ManualReviewStatus.Started,
                        prNumber: 3,
                        prUrl: 'https://github.com/owner/repo/pull/3',
                    },
                },
            }),
        );
        async function readStatus(): Promise<unknown> {
            return JSON.parse(await readFile(manualReviewStatePath, 'utf8'))['owner/repo'].deleted
                .status;
        }
        const stopListening = listenToManualReviewState(() => {});
        try {
            /** Lets the first poll see the folder, so the abort comes from a later poll. */
            await wait({
                milliseconds: 200,
            });
            assert.strictEquals(await readStatus(), ManualReviewStatus.Started);
            await rm(folder, {
                recursive: true,
                force: true,
            });
            await waitUntil.isTrue(async () => {
                return (await readStatus()) === ManualReviewStatus.Aborted;
            });
        } finally {
            stopListening();
        }
    });
});

describe(trackReviewRun.name, () => {
    it('refuses a second action until the first one finishes', async () => {
        const prUrl = 'https://github.com/owner/repo/pull/20';
        const firstAction = new DeferredPromise();
        const firstRun = trackReviewRun({
            prUrl,
            run() {
                return firstAction.promise;
            },
        });
        assert.isTrue(isReviewRunning(prUrl));
        await assert.throws(
            trackReviewRun({
                prUrl,
                run() {
                    return Promise.resolve();
                },
            }),
            {
                matchConstructor: ReviewBusyError,
            },
        );
        assert.isTrue(isReviewRunning(prUrl));
        firstAction.resolve();
        await firstRun;
        assert.isFalse(isReviewRunning(prUrl));
    });
});
