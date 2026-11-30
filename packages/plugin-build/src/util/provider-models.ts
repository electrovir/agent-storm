import {getEnumValues} from '@augment-vir/common';
import {AiProvider} from '../build-api.js';
import {type ProviderModelList} from '../ui/elements/vir-ai-chat-model-picker.element.js';
import {buildClient, defineBuildListSubscription} from './build-client.js';

const providerModelSubscriptions = getEnumValues(AiProvider).map((provider) => {
    return {
        provider,
        listenToModels: defineBuildListSubscription({
            read() {
                return buildClient.call('listModels', {
                    provider,
                });
            },
            listen(onChange) {
                return buildClient.listen('modelsChanged', (change) => {
                    if (change.provider === provider) {
                        onChange(change);
                    }
                });
            },
        }),
    };
});

/**
 * Reports each provider's models when they load, after reconnect, and when its CLI updates. A
 * failed refresh keeps the last list. The returned remover also discards pending reads.
 */
export function loadProviderModels(
    onList: (params: Readonly<{provider: AiProvider; list: ProviderModelList}>) => void,
) {
    const loadedProviders = new Set<AiProvider>();
    const removers = providerModelSubscriptions.map(({provider, listenToModels}) => {
        return listenToModels({
            onList({models}) {
                loadedProviders.add(provider);
                onList({
                    provider,
                    list: {
                        models,
                    },
                });
            },
            onError(errorMessage) {
                if (!loadedProviders.has(provider)) {
                    onList({
                        provider,
                        list: {
                            errorMessage,
                        },
                    });
                }
            },
        });
    });
    return async () => {
        await Promise.all(removers.map(async (remove) => await remove()));
    };
}
