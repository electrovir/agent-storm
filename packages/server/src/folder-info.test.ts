import {GitHubPollingDisableReason} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {convertDuration} from 'date-vir';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mock} from 'node:test';

const dataDir = mkdtempSync(join(tmpdir(), 'agent-storm-folder-info-'));
process.env.AGENT_STORM_DATA_DIR = dataDir;
process.once('exit', () => {
    rmSync(dataDir, {
        recursive: true,
        force: true,
    });
});

const {
    coldRepoPrTtl,
    computeRepoPrRefreshTtlByRepo,
    filterVisibleTargets,
    hotRepoPrTtl,
    isFolderRefreshDue,
    pauseGitHubForRateLimit,
    readGitHubPause,
} = await import('./folder-info.js');
const {updateAppState} = await import('./app-state.js');

const nowMs = 1_800_000_000_000;
const minuteMs = 60 * 1000;
const dayMs = 24 * 60 * minuteMs;

describe(pauseGitHubForRateLimit.name, () => {
    it('keeps the shared pause active when a refusal carries an expired reset time', async () => {
        const start = nowMs + 250;
        const minute = convertDuration(
            {
                minutes: 1,
            },
            {
                milliseconds: true,
            },
        );
        mock.timers.enable({
            apis: ['Date'],
            now: start,
        });
        try {
            const expiredReset = [
                'HTTP/2 403',
                'X-RateLimit-Remaining: 0',
                `X-RateLimit-Reset: ${Math.floor(start / 1000)}`,
            ].join('\r\n');
            await pauseGitHubForRateLimit('The GraphQL budget ran out.', expiredReset);
            assert.deepEquals(readGitHubPause(), {
                reason: GitHubPollingDisableReason.RateLimited,
                resumeAtMs: start + minute.milliseconds,
            });

            await pauseGitHubForRateLimit(
                'The GraphQL budget is still exhausted.',
                `${expiredReset}\r\nRetry-After: 120`,
            );
            await pauseGitHubForRateLimit('Another request was refused.', expiredReset);
            assert.deepEquals(readGitHubPause(), {
                reason: GitHubPollingDisableReason.RateLimited,
                resumeAtMs: start + 2 * minute.milliseconds,
            });
            mock.timers.setTime(start + 2 * minute.milliseconds);
            assert.isUndefined(readGitHubPause());
        } finally {
            mock.timers.reset();
            await updateAppState(() => undefined);
        }
    });
});

const repoPath = '/repos/solo';
const rootPath = '/repos/root';
const worktreePath = '/repos/root/branch-a';

/** No pane anywhere, which is the interesting case: every decision falls to config. */
function noLivePanes() {
    return false;
}

function noActivity() {
    return 0;
}

const noPrHistory: ReadonlySet<string> = new Set();

function soloRepoTarget() {
    return {
        folder: repoPath,
        parentRepoPath: null,
        createdAtMs: 0,
        isWorktreeRoot: false,
    };
}

function worktreeTargets() {
    return [
        {
            folder: rootPath,
            parentRepoPath: null,
            createdAtMs: 0,
            isWorktreeRoot: true,
        },
        {
            folder: worktreePath,
            parentRepoPath: rootPath,
            createdAtMs: 0,
            isWorktreeRoot: false,
        },
    ];
}

function repoActivityAt(lastInteractedAtMs: number) {
    return (path: string) => (path === repoPath ? lastInteractedAtMs : 0);
}

/** Untouched for two months — inactive by every measure. */
const staleRepoActivity = repoActivityAt(nowMs - 60 * dayMs);

describe(isFolderRefreshDue.name, () => {
    it('skips an idle folder that was read recently', () => {
        assert.isFalse(
            isFolderRefreshDue({
                target: soloRepoTarget(),
                hasLivePane: noLivePanes,
                repoActivityLookup: staleRepoActivity,
                folderActivityLookup: noActivity,
                lastRefreshedAtMs: nowMs - 10 * 1000,
                nowMs,
            }),
        );
    });

    it('reads a folder with a live pane without consulting activity', () => {
        assert.isTrue(
            isFolderRefreshDue({
                target: soloRepoTarget(),
                hasLivePane() {
                    return true;
                },
                repoActivityLookup: staleRepoActivity,
                folderActivityLookup() {
                    throw new Error('Live panes make the folder due without an activity read.');
                },
                lastRefreshedAtMs: nowMs - 10 * 1000,
                nowMs,
            }),
        );
    });
});

describe(computeRepoPrRefreshTtlByRepo.name, () => {
    it('skips a plain repo with no worktrees that has never shown a PR', () => {
        const ttlByRepo = computeRepoPrRefreshTtlByRepo({
            targets: [soloRepoTarget()],
            hasLivePane: noLivePanes,
            repoActivityLookup: staleRepoActivity,
            onlyShowRecent: false,
            everHadPrPaths: noPrHistory,
            nowMs,
        });
        assert.isUndefined(ttlByRepo.get(repoPath));
    });

    it('polls that same repo once it has shown a PR before', () => {
        const ttlByRepo = computeRepoPrRefreshTtlByRepo({
            targets: [soloRepoTarget()],
            hasLivePane: noLivePanes,
            repoActivityLookup: staleRepoActivity,
            onlyShowRecent: false,
            everHadPrPaths: new Set([repoPath]),
            nowMs,
        });
        assert.strictEquals(ttlByRepo.get(repoPath), coldRepoPrTtl);
    });

    it('polls a never-PR repo while it is active, so a first PR can be discovered', () => {
        const ttlByRepo = computeRepoPrRefreshTtlByRepo({
            targets: [soloRepoTarget()],
            hasLivePane(folder) {
                return folder === repoPath;
            },
            repoActivityLookup: staleRepoActivity,
            onlyShowRecent: false,
            everHadPrPaths: noPrHistory,
            nowMs,
        });
        assert.strictEquals(ttlByRepo.get(repoPath), hotRepoPrTtl);
    });

    it('treats a recent activation as active even with no pane running', () => {
        const ttlByRepo = computeRepoPrRefreshTtlByRepo({
            targets: [soloRepoTarget()],
            hasLivePane: noLivePanes,
            repoActivityLookup: repoActivityAt(nowMs - 2 * minuteMs),
            onlyShowRecent: false,
            everHadPrPaths: noPrHistory,
            nowMs,
        });
        assert.strictEquals(ttlByRepo.get(repoPath), hotRepoPrTtl);
    });

    it('polls a worktree group that has never shown a PR', () => {
        const ttlByRepo = computeRepoPrRefreshTtlByRepo({
            targets: worktreeTargets(),
            hasLivePane: noLivePanes,
            repoActivityLookup: noActivity,
            onlyShowRecent: true,
            everHadPrPaths: noPrHistory,
            nowMs,
        });
        assert.deepEquals(Array.from(ttlByRepo.entries()), [
            [
                rootPath,
                coldRepoPrTtl,
            ],
        ]);
    });

    it('uses all checkouts in a due repo and skips other repos', () => {
        const ttlByRepo = computeRepoPrRefreshTtlByRepo({
            targets: [
                soloRepoTarget(),
                ...worktreeTargets(),
            ],
            dueRepoPaths: new Set([
                rootPath,
            ]),
            hasLivePane(folder) {
                return folder === worktreePath;
            },
            repoActivityLookup: noActivity,
            onlyShowRecent: false,
            everHadPrPaths: noPrHistory,
            nowMs,
        });
        assert.deepEquals(Array.from(ttlByRepo.entries()), [
            [
                rootPath,
                hotRepoPrTtl,
            ],
        ]);
    });

    it('skips a PR-having repo that the sidebar is hiding', () => {
        const ttlByRepo = computeRepoPrRefreshTtlByRepo({
            targets: [soloRepoTarget()],
            hasLivePane: noLivePanes,
            repoActivityLookup: staleRepoActivity,
            onlyShowRecent: true,
            everHadPrPaths: new Set([repoPath]),
            nowMs,
        });
        assert.isUndefined(ttlByRepo.get(repoPath));
    });
});

describe(filterVisibleTargets.name, () => {
    const targets = [
        soloRepoTarget(),
        ...worktreeTargets(),
    ];

    it('limits a restricted member to the folders of their repos', () => {
        assert.deepEquals(
            [
                undefined,
                {
                    folders: [rootPath],
                },
                {
                    folders: [],
                },
            ].map((access) => {
                return filterVisibleTargets(targets, access).map((target) => target.folder);
            }),
            [
                [
                    repoPath,
                    rootPath,
                    worktreePath,
                ],
                [
                    rootPath,
                    worktreePath,
                ],
                [],
            ],
        );
    });

    it('reads the allowlist once and reuses the fully visible folder list', () => {
        let pathReads = 0;
        const folders = new Proxy(
            [
                repoPath,
                rootPath,
            ],
            {
                get(target, key, receiver) {
                    if (key === '0' || key === '1') {
                        pathReads++;
                    }
                    return Reflect.get(target, key, receiver);
                },
            },
        );
        assert.strictEquals(
            filterVisibleTargets(targets, {
                folders,
            }),
            targets,
        );
        assert.strictEquals(pathReads, folders.length);
    });

    it('checks access again when the layout moves between repos', () => {
        const interleaved = [
            ...worktreeTargets().toReversed(),
            soloRepoTarget(),
            ...worktreeTargets(),
        ];
        assert.deepEquals(
            filterVisibleTargets(interleaved, {
                folders: [rootPath],
            }).map(({folder}) => folder),
            [
                worktreePath,
                rootPath,
                rootPath,
                worktreePath,
            ],
        );
    });
});
