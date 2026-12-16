import {type SelectFrom} from '@augment-vir/common';
import {type AiProvider, type ProviderModel} from '../build-api.js';
import {type openListingCache} from './listing-cache.js';

/** Whose models to list: a provider logged in with an auth method, or with the server's own login. */
export type ModelListingTarget = Readonly<{
    provider: AiProvider;
    /** Empty for the server's own login. */
    authMethodId: string;
}>;

/**
 * Lists each provider's models once per process for each auth method, keeping each listing in the
 * listing cache under `provider:authMethodId`. Reads answer from that cache while a listing runs. A
 * failed listing is dropped so the next read retries.
 */
export function createModelListings({
    listModels,
    listingCache,
}: Readonly<{
    listModels(target: ModelListingTarget): Promise<ProviderModel[]>;
    listingCache: SelectFrom<
        Awaited<ReturnType<typeof openListingCache>>,
        {readModels: true; saveModels: true}
    >;
}>) {
    const listings = new Map<
        string,
        ModelListingTarget & Readonly<{listing: Promise<ProviderModel[]>}>
    >();

    function toKey({provider, authMethodId}: ModelListingTarget) {
        return `${provider}:${authMethodId}`;
    }

    function list(target: ModelListingTarget) {
        const key = toKey(target);
        const existing = listings.get(key);
        if (existing) {
            return existing.listing;
        }
        const listing = listModels(target);
        listings.set(key, {
            ...target,
            listing,
        });
        void listing.then(
            (models) => {
                if (listings.get(key)?.listing === listing) {
                    listingCache.saveModels(key, models);
                }
            },
            () => {
                if (listings.get(key)?.listing === listing) {
                    listings.delete(key);
                }
            },
        );
        return listing;
    }

    return {
        async read(target: ModelListingTarget) {
            const listing = list(target);
            return listingCache.readModels(toKey(target)) || (await listing);
        },
        /**
         * Lists the provider's models again for the server's own login and every auth method listed
         * so far, as after its CLI updated.
         */
        relist(provider: AiProvider) {
            const authMethodIds = new Set([
                '',
                ...[...listings.values()]
                    .filter((entry) => entry.provider === provider)
                    .map((entry) => entry.authMethodId),
            ]);
            return [...authMethodIds].map((authMethodId) => {
                listings.delete(
                    toKey({
                        provider,
                        authMethodId,
                    }),
                );
                return {
                    authMethodId,
                    listing: list({
                        provider,
                        authMethodId,
                    }),
                };
            });
        },
    };
}
