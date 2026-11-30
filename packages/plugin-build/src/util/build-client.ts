import {createPluginApiClient} from '@agent-storm/core/frontend';
import {extractErrorMessage} from '@augment-vir/common';
import {buildApi} from '../build-api.js';

/** Calls the Build plugin's server part. */
export const buildClient = createPluginApiClient(buildApi);

export function defineBuildListSubscription<Snapshot>({
    read,
    listen,
}: Readonly<{
    read: () => Promise<Snapshot>;
    listen: (onChange: (snapshot: NoInfer<Snapshot>) => void) => () => Promise<void>;
}>) {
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
                const snapshot = await read();
                if (subscription.revision === revision) {
                    onList(snapshot);
                }
            } catch (error) {
                if (subscription.revision === revision) {
                    onError?.(extractErrorMessage(error));
                }
            }
        }
        const removeChanges = listen((snapshot) => {
            if (subscription.revision != undefined) {
                subscription.revision++;
                onList(snapshot);
            }
        });
        const removeReconnect = buildClient.listenToReconnect(refresh);
        void refresh();
        return async () => {
            subscription.revision = undefined;
            removeReconnect();
            await removeChanges();
        };
    };
}

/** Lists saved auth methods and keeps reporting their changes until the returned remover runs. */
export const listenToAuthMethods = defineBuildListSubscription({
    read() {
        return buildClient.call('listAuthMethods', {});
    },
    listen(onChange) {
        return buildClient.listen('authMethodsChanged', onChange);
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
