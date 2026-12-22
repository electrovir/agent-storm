import {PrStatus} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {afterEach} from 'node:test';
import {
    applyPluginPrStatusOverrides,
    archiveRepoThreads,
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
        assert.strictEquals(
            await applyPluginPrStatusOverrides({
                ...branch,
                prStatus: PrStatus.AwaitingReview,
            }),
            PrStatus.Approved,
        );
    });

    it('returns the given status when no plugin overrides it', () => {
        assert.strictEquals(
            applyPluginPrStatusOverrides({
                ...branch,
                prStatus: PrStatus.AwaitingReview,
            }),
            PrStatus.AwaitingReview,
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
});
