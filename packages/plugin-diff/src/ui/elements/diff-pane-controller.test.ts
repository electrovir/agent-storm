import {GitDiffSide, GitFileChange, type PluginCallResponse} from '@agent-storm/common';
import {reviewClient, type reviewApi} from '@agent-storm/plugin-review';
import {assert, assertWrap} from '@augment-vir/assert';
import {
    DeferredPromise,
    pickObjectKeys,
    selectFrom,
    wrapPromiseInTimeout,
} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {type GitDiffStatus} from '../../diff-api.js';
import {toSelectValue} from '../../util/diff-status.js';
import {createDiffPaneController, createDiffPaneState} from './diff-pane-controller.js';
import {diffClient} from './diff-pane-requests.js';

describe(createDiffPaneController.name, () => {
    it('opens a listed file without restarting or discarding pending review details', async () => {
        const folder = '/fixtures/file-selection';
        const state = {
            ...createDiffPaneState(),
            armedFolder: folder,
        };
        const paths = [
            'first.ts',
            'second.ts',
        ];
        const status = {
            staged: paths.map((path) => {
                return {
                    path,
                    change: GitFileChange.Modified,
                    insertions: 1,
                    deletions: 0,
                };
            }),
            unstaged: [],
            pullRequest: [],
        } satisfies GitDiffStatus;
        const calls = {
            statuses: 0,
            files: [] as string[],
            reviewDetails: 0,
        };
        const firstFileShown = new DeferredPromise<void>();
        const detailsRead = new DeferredPromise<
            PluginCallResponse<typeof reviewApi, 'readReviewDetails'>
        >();
        const reviewDetails = {
            comments: [
                {
                    id: 'example-comment',
                    path: 'second.ts',
                    line: 1,
                    body: 'A review comment.',
                },
            ],
            fileExplanations: {
                'second.ts': 'A file explanation.',
            },
        };
        const originalClient = pickObjectKeys(diffClient, [
            'call',
        ]);
        const originalReviewClient = pickObjectKeys(reviewClient, [
            'call',
        ]);
        Object.assign(diffClient, {
            call(name: string, {path}: Readonly<{path?: string | undefined}>) {
                if (name === 'readStatus') {
                    calls.statuses++;
                    return Promise.resolve(status);
                }
                assert.strictEquals(name, 'readFile');
                calls.files.push(assertWrap.isDefined(path));
                return Promise.resolve({
                    oldContent: '',
                    newContent: path,
                    isImage: false,
                    tooLargeOrBinary: false,
                    canShowAnyway: false,
                });
            },
        });
        Object.assign(reviewClient, {
            call(name: string) {
                assert.strictEquals(name, 'readReviewDetails');
                calls.reviewDetails++;
                return detailsRead.promise;
            },
        });
        const controller = createDiffPaneController({
            inputs: {
                folder,
                active: true,
                enableComments: true,
            },
            state,
            updateState(update) {
                Object.assign(state, update);
                if (update.fileRead?.request.path === 'first.ts') {
                    firstFileShown.resolve();
                }
            },
            saveSelection() {},
        });
        const refresh = controller.refresh();
        try {
            await wrapPromiseInTimeout(
                {
                    seconds: 1,
                },
                firstFileShown.promise,
            );
            await controller.selectFile(toSelectValue(GitDiffSide.Staged, 'second.ts'));
            detailsRead.resolve(reviewDetails);
            await refresh;
            assert.deepEquals(
                {
                    ...calls,
                    openedPath: state.fileRead?.request.path,
                    ...selectFrom(state, {
                        reviewComments: true,
                        fileExplanations: true,
                    }),
                },
                {
                    statuses: 1,
                    files: paths,
                    reviewDetails: 1,
                    openedPath: 'second.ts',
                    reviewComments: reviewDetails.comments,
                    fileExplanations: reviewDetails.fileExplanations,
                },
            );
        } finally {
            if (!detailsRead.isSettled) {
                detailsRead.resolve({});
            }
            await refresh;
            Object.assign(diffClient, originalClient);
            Object.assign(reviewClient, originalReviewClient);
        }
    });

    it('shows the newest review details while Git status is pending', async () => {
        const folder = '/fixtures/review-details';
        const previousDetails = {
            comments: [
                {
                    id: 'deleted-comment',
                    path: 'example.ts',
                    line: 1,
                    body: 'An older comment.',
                },
            ],
            fileExplanations: {
                'example.ts': 'An older explanation.',
            },
        };
        const state = {
            ...createDiffPaneState(),
            armedFolder: folder,
            reviewComments: previousDetails.comments,
            fileExplanations: previousDetails.fileExplanations,
        };
        const earlierStatus = new DeferredPromise<GitDiffStatus>();
        const currentStatus = new DeferredPromise<GitDiffStatus>();
        const earlierDetails = new DeferredPromise<
            PluginCallResponse<typeof reviewApi, 'readReviewDetails'>
        >();
        const detailsShown = new DeferredPromise<void>();
        const currentExplanations = {
            'example.ts': 'Current explanation.',
        };
        const emptyStatus = {
            staged: [],
            unstaged: [],
            pullRequest: [],
        };
        const statusReads = [
            earlierStatus.promise,
            currentStatus.promise,
        ];
        const detailsReads = [
            earlierDetails.promise,
            Promise.resolve({
                comments: [],
                fileExplanations: currentExplanations,
            }),
        ];
        const originalDiffClient = pickObjectKeys(diffClient, [
            'call',
        ]);
        const originalReviewClient = pickObjectKeys(reviewClient, [
            'call',
        ]);
        Object.assign(diffClient, {
            call() {
                return assertWrap.isDefined(statusReads.shift());
            },
        });
        Object.assign(reviewClient, {
            call() {
                return assertWrap.isDefined(detailsReads.shift());
            },
        });
        const controller = createDiffPaneController({
            inputs: {
                folder,
                active: true,
                enableComments: true,
            },
            state,
            updateState(update) {
                Object.assign(state, update);
                if (update.fileExplanations === currentExplanations) {
                    detailsShown.resolve();
                }
            },
            saveSelection() {},
        });

        const earlier = controller.refresh();
        const current = controller.refresh();
        try {
            await wrapPromiseInTimeout(
                {
                    seconds: 1,
                },
                detailsShown.promise,
            );
            assert.isUndefined(state.status);
            const detailFields = {
                reviewComments: true,
                fileExplanations: true,
            } as const;
            const expectedDetails = {
                reviewComments: [],
                fileExplanations: currentExplanations,
            };
            assert.deepEquals(selectFrom(state, detailFields), expectedDetails);

            earlierStatus.resolve(emptyStatus);
            earlierDetails.resolve(previousDetails);
            await earlier;
            assert.deepEquals(selectFrom(state, detailFields), expectedDetails);
        } finally {
            if (!earlierStatus.isSettled) {
                earlierStatus.resolve(emptyStatus);
            }
            if (!earlierDetails.isSettled) {
                earlierDetails.resolve({});
            }
            currentStatus.resolve(emptyStatus);
            await Promise.all([
                earlier,
                current,
            ]);
            Object.assign(diffClient, originalDiffClient);
            Object.assign(reviewClient, originalReviewClient);
        }
    });
});
