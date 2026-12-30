import {
    createKeyedSingleFlight,
    type PluginCallRequest,
    type PluginCallResponse,
} from '@agent-storm/common';
import {createPluginApiClient} from '@agent-storm/core/frontend';
import {extractErrorMessage} from '@augment-vir/common';
import {buildApi} from '../build-api.js';

/** Calls the Build plugin's server part. */
export const buildClient = createPluginApiClient(buildApi);

const modelListingReads = createKeyedSingleFlight<
    string,
    PluginCallResponse<typeof buildApi, 'listModels'>
>();

export const buildModelListings = {
    read(request: Readonly<PluginCallRequest<typeof buildApi, 'listModels'>>) {
        return modelListingReads.run(
            JSON.stringify([
                request.provider,
                request.customProviderId || '',
                request.authMethodId || '',
            ]),
            () => buildClient.call('listModels', request),
        );
    },
    invalidate() {
        modelListingReads.discardAll();
    },
};

/**
 * Defines a list subscription. Every subscription from one definition shares one read and one
 * listener pair, and the listeners stop with the last subscriber.
 */
export function defineBuildListSubscription<Snapshot>({
    read,
    listen,
}: Readonly<{
    read: () => Promise<Snapshot>;
    listen: (
        onChange: (snapshot: NoInfer<Snapshot>) => void,
        /** For an event that only says the list changed. */
        readAgain: () => Promise<void>,
    ) => () => Promise<void>;
}>) {
    const shared: {
        reading: Promise<Snapshot> | undefined;
        subscribers: ReadonlyArray<
            Readonly<{
                refresh: () => Promise<void>;
                applyChange: (snapshot: Snapshot) => void;
            }>
        >;
        removeListeners: (() => Promise<void>) | undefined;
    } = {
        reading: undefined,
        subscribers: [],
        removeListeners: undefined,
    };

    function readSnapshot() {
        if (shared.reading) {
            return shared.reading;
        }
        const reading = read().finally(() => {
            if (shared.reading === reading) {
                shared.reading = undefined;
            }
        });
        shared.reading = reading;
        return reading;
    }

    function startListListeners() {
        const lifetime = {
            isListening: true,
        };
        async function readAgain() {
            if (lifetime.isListening) {
                /** A read started before now could predate the change, or ones missed while offline. */
                shared.reading = undefined;
                await Promise.all(shared.subscribers.map((subscriber) => subscriber.refresh()));
            }
        }
        const removeChanges = listen((snapshot) => {
            if (lifetime.isListening) {
                /** A read started before this change would hand later subscribers a stale snapshot. */
                shared.reading = undefined;
                shared.subscribers.forEach((subscriber) => subscriber.applyChange(snapshot));
            }
        }, readAgain);
        const removeReconnect = buildClient.listenToReconnect(readAgain);
        return async () => {
            lifetime.isListening = false;
            removeReconnect();
            await removeChanges();
        };
    }

    return function listenToList({
        onList,
        onError,
    }: Readonly<{
        onList: (snapshot: Snapshot) => void;
        onError?: ((message: string) => void) | undefined;
    }>) {
        const subscription: {revision: number | undefined} = {
            revision: 0,
        };
        async function refresh() {
            if (subscription.revision == undefined) {
                return;
            }
            const revision = ++subscription.revision;
            try {
                const snapshot = await readSnapshot();
                if (subscription.revision === revision) {
                    onList(snapshot);
                }
            } catch (error) {
                if (subscription.revision === revision) {
                    onError?.(extractErrorMessage(error));
                }
            }
        }
        const subscriber = {
            refresh,
            applyChange(snapshot: Snapshot) {
                if (subscription.revision != undefined) {
                    subscription.revision++;
                    onList(snapshot);
                }
            },
        };
        shared.subscribers = [
            ...shared.subscribers,
            subscriber,
        ];
        if (shared.subscribers.length === 1) {
            shared.removeListeners = startListListeners();
        }
        void refresh();
        return async () => {
            subscription.revision = undefined;
            shared.subscribers = shared.subscribers.filter((entry) => {
                return entry !== subscriber;
            });
            if (!shared.subscribers.length) {
                const removeListeners = shared.removeListeners;
                shared.removeListeners = undefined;
                shared.reading = undefined;
                await removeListeners?.();
            }
        };
    };
}

/** Lists saved auth methods and keeps reporting their changes until the returned remover runs. */
export const listenToAuthMethods = defineBuildListSubscription({
    read() {
        return buildClient.call('listAuthMethods', {});
    },
    listen(onChange) {
        return buildClient.listen('authMethodsChanged', (snapshot) => {
            buildModelListings.invalidate();
            onChange(snapshot);
        });
    },
});

export const listenToCustomProviders = defineBuildListSubscription({
    read() {
        return buildClient.call('listCustomProviders', {});
    },
    listen(onChange, readAgain) {
        return buildClient.listen('customProvidersChanged', () => {
            buildModelListings.invalidate();
            return readAgain();
        });
    },
});

export const listenToCliUpdates = defineBuildListSubscription({
    read() {
        return buildClient.call('listCliUpdates', {});
    },
    listen(onChange) {
        return buildClient.listen('cliUpdatesChanged', onChange);
    },
});

export const listenToSpeedTierProblems = defineBuildListSubscription({
    read() {
        return buildClient.call('listSpeedTierProblems', {});
    },
    listen(onChange) {
        return buildClient.listen('speedTierProblemsChanged', onChange);
    },
});
