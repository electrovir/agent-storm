import {AiProvider} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {type CliUpdate} from '../build-api.js';
import {createCliUpdates} from './cli-updates.js';
import {type ProviderAdapter} from './providers/provider-session.js';

/** Codex at `1.0.0` with `2.0.0` out, which `update` installs once `install` resolves. */
function createFakeProviders(install: () => Promise<void>) {
    const state = {
        installedVersion: '1.0.0',
        updateCount: 0,
    };
    return {
        state,
        providers: {
            [AiProvider.Claude]: {} satisfies Partial<ProviderAdapter> as ProviderAdapter,
            [AiProvider.Codex]: {
                cliUpdater: {
                    findUpdate() {
                        return Promise.resolve(
                            state.installedVersion === '2.0.0'
                                ? undefined
                                : {
                                      installedVersion: state.installedVersion,
                                      latestVersion: '2.0.0',
                                  },
                        );
                    },
                    async update() {
                        state.updateCount++;
                        await install();
                        state.installedVersion = '2.0.0';
                    },
                },
            } satisfies Partial<ProviderAdapter> as ProviderAdapter,
            [AiProvider.Antigravity]: {} satisfies Partial<ProviderAdapter> as ProviderAdapter,
            [AiProvider.Custom]: {} satisfies Partial<ProviderAdapter> as ProviderAdapter,
        },
    };
}

const codexUpdate: CliUpdate = {
    provider: AiProvider.Codex,
    installedVersion: '1.0.0',
    latestVersion: '2.0.0',
    isUpdating: false,
    errorMessage: '',
};

describe(createCliUpdates.name, () => {
    it('reports one update in progress, then none once it installs', async () => {
        const install = Promise.withResolvers<void>();
        const {state, providers} = createFakeProviders(() => install.promise);
        const reports: CliUpdate[][] = [];
        const updatedProviders: AiProvider[] = [];
        const isDone = Promise.withResolvers<void>();
        const tracker = createCliUpdates({
            providers,
            onChange(cliUpdates) {
                reports.push(cliUpdates);
                if (!cliUpdates.length) {
                    isDone.resolve();
                }
            },
            onUpdated(provider) {
                updatedProviders.push(provider);
                return Promise.resolve();
            },
        });

        assert.deepEquals(await tracker.list(), [
            codexUpdate,
        ]);
        tracker.startUpdate(AiProvider.Codex);
        tracker.startUpdate(AiProvider.Codex);
        install.resolve();
        await isDone.promise;

        assert.deepEquals(
            {
                reports,
                updatedProviders,
                updateCount: state.updateCount,
            },
            {
                reports: [
                    [
                        {
                            ...codexUpdate,
                            isUpdating: true,
                        },
                    ],
                    [],
                ],
                updatedProviders: [
                    AiProvider.Codex,
                ],
                updateCount: 1,
            },
        );
    });
    it('finishes installing after a progress report fails', async () => {
        const {state, providers} = createFakeProviders(() => Promise.resolve());
        const finished = Promise.withResolvers<CliUpdate[]>();
        const tracker = createCliUpdates({
            providers,
            onChange(cliUpdates) {
                if (cliUpdates.some(({isUpdating}) => isUpdating)) {
                    throw new Error('Progress report failed.');
                }
                finished.resolve(cliUpdates);
            },
            onUpdated() {
                return Promise.resolve();
            },
        });

        tracker.startUpdate(AiProvider.Codex);
        assert.deepEquals(
            {
                remainingUpdates: await finished.promise,
                installCount: state.updateCount,
            },
            {
                remainingUpdates: [],
                installCount: 1,
            },
        );
    });

    it('reports why an update failed', async () => {
        const {providers} = createFakeProviders(() => {
            return Promise.reject(new Error('Installer exited with status 1.'));
        });
        const isDone = Promise.withResolvers<CliUpdate[]>();
        const tracker = createCliUpdates({
            providers,
            onChange(cliUpdates) {
                if (!cliUpdates.some(({isUpdating}) => isUpdating)) {
                    isDone.resolve(cliUpdates);
                }
            },
            onUpdated() {
                return Promise.resolve();
            },
        });

        tracker.startUpdate(AiProvider.Codex);

        assert.deepEquals(await isDone.promise, [
            {
                ...codexUpdate,
                errorMessage: 'Installer exited with status 1.',
            },
        ]);
    });
});
