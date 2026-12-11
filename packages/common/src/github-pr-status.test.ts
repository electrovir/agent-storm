import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {PrStatus} from './enums.js';
import {
    countAwaitedReviewers,
    parseInsertedCodeOwners,
    toOpenPrStatus,
} from './github-pr-status.js';
import {RawMergeState, RawReviewDecision, RawReviewState} from './github-raw-enums.js';

const basePr: Parameters<typeof toOpenPrStatus>[0] = {
    mergeStateStatus: RawMergeState.Blocked,
    reviewDecision: RawReviewDecision.Approved,
    body: '',
    author: {
        login: 'pr-author',
    },
    headRef: undefined,
    latestOpinionatedReviews: {
        nodes: [],
    },
    viewerLatestReviewRequest: undefined,
    viewerDidAuthor: false,
    reviewThreads: {
        nodes: [],
    },
    reviewRequests: {
        totalCount: 0,
    },
};

const viewerApproval = {
    state: RawReviewState.Approved,
    viewerDidAuthor: true,
    author: {
        login: 'the-viewer',
    },
};

function toCodeOwnerBody(lines: ReadonlyArray<string>) {
    return [
        '<!-- code owners start -->',
        ...lines,
        '<!-- code owners end -->',
    ].join('\n');
}

describe(toOpenPrStatus.name, () => {
    it('keeps awaiting review when the merge is clean but the viewer is still asked to review', () => {
        assert.deepEquals(
            [
                toOpenPrStatus({
                    ...basePr,
                    mergeStateStatus: RawMergeState.Clean,
                    viewerLatestReviewRequest: {
                        id: 'request',
                    },
                }),
                toOpenPrStatus({
                    ...basePr,
                    mergeStateStatus: RawMergeState.Clean,
                }),
            ],
            [
                PrStatus.AwaitingReview,
                PrStatus.ReadyToMerge,
            ],
        );
    });

    it('waits on an unapproved code owner even though GitHub reports the PR approved', () => {
        assert.strictEquals(
            toOpenPrStatus({
                ...basePr,
                body: toCodeOwnerBody(['@pr-author @other-owner']),
                latestOpinionatedReviews: {
                    nodes: [
                        viewerApproval,
                    ],
                },
            }),
            PrStatus.AwaitingOtherReviews,
        );
    });
});

describe(countAwaitedReviewers.name, () => {
    it('skips the author and approved owners, and never drops below the request count', () => {
        const body = toCodeOwnerBody(['@pr-author @approved-owner @waiting-owner']);
        const latestOpinionatedReviews = {
            nodes: [
                {
                    state: RawReviewState.Approved,
                    viewerDidAuthor: false,
                    author: {
                        login: 'Approved-Owner',
                    },
                },
            ],
        };
        assert.deepEquals(
            [
                1,
                3,
            ].map((totalCount) => {
                return countAwaitedReviewers({
                    body,
                    author: basePr.author,
                    latestOpinionatedReviews,
                    reviewRequests: {
                        totalCount,
                    },
                });
            }),
            [
                1,
                3,
            ],
        );
    });
});

describe(parseInsertedCodeOwners.name, () => {
    it('dedupes repeated owners and ignores bullet lines', () => {
        assert.deepEquals(
            parseInsertedCodeOwners(
                toCodeOwnerBody([
                    '@first-owner @second-owner @first-owner',
                    '- [file](https://example.com/@types/node) @bullet-owner',
                ]),
            ),
            [
                'first-owner',
                'second-owner',
            ],
        );
    });

    it('is undefined without a code owners block', () => {
        assert.isUndefined(parseInsertedCodeOwners('no block @someone'));
    });
});
