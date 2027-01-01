import {PrReviewNotReadyReason, PrStatus, WatchModeStatus} from '@agent-storm/common';
import {assert, assertWrap} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {afterEach} from 'node:test';
import {
    applyPluginPrStatusOverrides,
    archiveRepoThreads,
    createPluginWatchModeReader,
    isFolderBusyInPlugins,
    setPluginFolderHooks,
    setPluginWatchMode,
} from './plugin-folder-hooks.js';

const pluginIds = [
    'first-plugin',
    'second-plugin',
];

const branch = {
    folder: '/folder',
    owner: 'owner',
    repoName: 'repo',
    branchName: 'branch',
};

describe('plugin folder hooks', () => {
    afterEach(() => {
        pluginIds.forEach((pluginId) => {
            setPluginFolderHooks({
                pluginId,
                hooks: undefined,
            });
        });
    });

    it('combines a synchronous busy answer with an asynchronous one', async () => {
        setPluginFolderHooks({
            pluginId: 'first-plugin',
            hooks: {
                isFolderBusy() {
                    return false;
                },
            },
        });
        setPluginFolderHooks({
            pluginId: 'second-plugin',
            hooks: {
                isFolderBusy() {
                    return Promise.resolve(false);
                },
            },
        });
        assert.isFalse(await isFolderBusyInPlugins('/folder'));

        setPluginFolderHooks({
            pluginId: 'first-plugin',
            hooks: {
                isFolderBusy() {
                    return true;
                },
            },
        });
        assert.isTrue(await isFolderBusyInPlugins('/folder'));
    });

    it('prevents hiding when the thread archive fails or is unavailable', async () => {
        await assert.throws(archiveRepoThreads(branch.folder));
        setPluginFolderHooks({
            pluginId: 'first-plugin',
            hooks: {
                archiveRepoThreads(repoPath) {
                    assert.strictEquals(repoPath, branch.folder);
                    throw new Error('Archive failed.');
                },
            },
        });
        await assert.throws(archiveRepoThreads(branch.folder), {
            matchMessage: 'Archive failed.',
        });
    });

    it('rejects when a busy hook throws', async () => {
        setPluginFolderHooks({
            pluginId: 'first-plugin',
            hooks: {
                isFolderBusy() {
                    throw new Error('hook failed');
                },
            },
        });
        await assert.throws(isFolderBusyInPlugins('/folder'), {
            matchMessage: 'hook failed',
        });
    });

    it('chains PR status overrides in registration order', async () => {
        setPluginFolderHooks({
            pluginId: 'first-plugin',
            hooks: {
                overridePrStatus({prStatus}) {
                    assert.strictEquals(prStatus, PrStatus.AwaitingReview);
                    return PrStatus.ReviewStarted;
                },
            },
        });
        setPluginFolderHooks({
            pluginId: 'second-plugin',
            hooks: {
                overridePrStatus({prStatus}) {
                    assert.strictEquals(prStatus, PrStatus.ReviewStarted);
                    return Promise.resolve(PrStatus.Approved);
                },
            },
        });
        assert.deepEquals(
            await applyPluginPrStatusOverrides({
                ...branch,
                prStatus: PrStatus.AwaitingReview,
            }),
            {
                prStatus: PrStatus.Approved,
            },
        );
    });

    it('preserves reviewNotReadyReason from a status override', async () => {
        setPluginFolderHooks({
            pluginId: 'first-plugin',
            hooks: {
                overridePrStatus({prStatus}) {
                    return {
                        prStatus,
                        reviewNotReadyReason: PrReviewNotReadyReason.ChecksRunning,
                    };
                },
            },
        });
        assert.deepEquals(
            await applyPluginPrStatusOverrides({
                ...branch,
                prStatus: PrStatus.AwaitingReview,
            }),
            {
                prStatus: PrStatus.AwaitingReview,
                reviewNotReadyReason: PrReviewNotReadyReason.ChecksRunning,
            },
        );
    });

    it('returns the given status when no plugin overrides it', () => {
        assert.deepEquals(
            applyPluginPrStatusOverrides({
                ...branch,
                prStatus: PrStatus.AwaitingReview,
            }),
            {
                prStatus: PrStatus.AwaitingReview,
            },
        );
    });

    it('drops a removed plugin from every hook method', async () => {
        setPluginFolderHooks({
            pluginId: 'first-plugin',
            hooks: {
                isFolderBusy() {
                    return true;
                },
                setWatchMode() {
                    return Promise.resolve();
                },
            },
        });
        setPluginFolderHooks({
            pluginId: 'first-plugin',
            hooks: undefined,
        });
        assert.isFalse(await isFolderBusyInPlugins('/folder'));
        await assert.throws(
            setPluginWatchMode({
                folder: '/folder',
                isEnabled: true,
            }),
        );
    });

    it('rejects turning on watch mode when no plugin provides it', async () => {
        await assert.throws(
            setPluginWatchMode({
                folder: '/folder',
                isEnabled: true,
            }),
            {
                matchMessage: 'No running plugin has watch mode',
            },
        );
    });

    it('reads Watch status from a snapshot in plugin order with each hook as its receiver', () => {
        assert.isUndefined(createPluginWatchModeReader());
        const watching = {
            status: WatchModeStatus.Watching,
            message: '',
            sessionId: '',
        };
        const paused = {
            ...watching,
            status: WatchModeStatus.Paused,
        };
        const firstHooks = {
            readWatchMode(folder: string) {
                assert.strictEquals(this, firstHooks);
                assert.strictEquals(folder, branch.folder);
                return watching;
            },
        };
        setPluginFolderHooks({
            pluginId: 'first-plugin',
            hooks: firstHooks,
        });
        const secondHooks = {
            readWatchMode() {
                assert.strictEquals(this, secondHooks);
                return paused;
            },
        };
        setPluginFolderHooks({
            pluginId: 'second-plugin',
            hooks: secondHooks,
        });
        const readWatchMode = assertWrap.isDefined(createPluginWatchModeReader());
        assert.deepEquals(readWatchMode(branch.folder), watching);
        setPluginFolderHooks({
            pluginId: 'first-plugin',
            hooks: undefined,
        });
        assert.deepEquals(readWatchMode(branch.folder), watching);
        assert.deepEquals(createPluginWatchModeReader()?.(branch.folder), paused);
    });
});
