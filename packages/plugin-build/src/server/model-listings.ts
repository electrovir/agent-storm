import {check} from '@augment-vir/assert';
import {awaitedForEach, wait, wrapPromiseInTimeout, type SelectFrom} from '@augment-vir/common';
import {AiProvider, type ProviderModel} from '../build-api.js';
import {type openListingCache} from './listing-cache.js';

/** Whose models to list: a provider logged in with an auth method, or with the server's own login. */
export type ModelListingTarget = Readonly<{
    provider: AiProvider;
    /** Empty for the server's own login. */
    authMethodId: string;
}>;

/** Reads keep showing the last successful listing while a refresh runs. */
export function createModelListings({
    listModels,
    listingCache,
    onChange,
}: Readonly<{
    listModels(
        target: ModelListingTarget,
        previousModels: ReadonlyArray<Readonly<ProviderModel>> | undefined,
    ): Promise<ProviderModel[]>;
    listingCache: SelectFrom<
        Awaited<ReturnType<typeof openListingCache>>,
        {readModels: true; saveModels: true}
    >;
    onChange(target: ModelListingTarget, models: ProviderModel[]): void;
}>) {
    const listings = new Map<
        string,
        {
            target: ModelListingTarget;
            listing: Promise<ProviderModel[]> | undefined;
            isPending: boolean;
        }
    >();

    function toKey({provider, authMethodId}: ModelListingTarget) {
        return `${provider}:${authMethodId}`;
    }

    function list(target: ModelListingTarget) {
        const key = toKey(target);
        const previous = listings.get(key);
        const listing = wrapPromiseInTimeout(
            {
                minutes: 2,
            },
            listModels(target, listingCache.readModels(key)),
        );
        const entry = {
            target,
            listing,
            isPending: true,
        };
        listings.set(key, entry);
        void listing.then(
            (models) => {
                if (listings.get(key) !== entry) {
                    return;
                }
                entry.isPending = false;
                const cached = listingCache.readModels(key);
                const isRefresh = !!cached || !!previous;
                if (!check.deepEquals(cached, models)) {
                    listingCache.saveModels(key, models);
                    if (isRefresh) {
                        onChange(target, models);
                    }
                }
            },
            () => {
                if (listings.get(key) === entry) {
                    listings.set(key, {
                        target,
                        listing: undefined,
                        isPending: false,
                    });
                }
            },
        );
        return listing;
    }

    return {
        async read(target: ModelListingTarget) {
            const key = toKey(target);
            const listing = listings.get(key)?.listing || list(target);
            const cached = listingCache.readModels(key);
            if (
                target.provider === AiProvider.Claude &&
                !cached?.some((model) => model.resolvedId)
            ) {
                try {
                    return await listing;
                } catch (error) {
                    if (cached) {
                        return cached;
                    }
                    throw error;
                }
            }
            return cached || (await listing);
        },
        forget(authMethodId: string) {
            listings.forEach(({target}, key) => {
                if (target.authMethodId === authMethodId) {
                    listings.delete(key);
                }
            });
        },
        /**
         * Lists again every login listed so far, one at a time, swallowing failures. With
         * `provider`, as after its CLI or SDK updated, this also covers the server login and
         * supersedes listings still running. Without it, running listings are left alone.
         */
        async relist(this: void, provider?: AiProvider) {
            const targets = [...listings.values()]
                .map(({target}) => target)
                .filter((target) => !provider || target.provider === provider);
            if (provider && !targets.some((target) => !target.authMethodId)) {
                targets.unshift({
                    provider,
                    authMethodId: '',
                });
            }
            await awaitedForEach(targets, async (target, index) => {
                if (index) {
                    await wait({
                        milliseconds: 500,
                    });
                }
                const entry = listings.get(toKey(target));
                if ((!entry && target.authMethodId) || (!provider && entry?.isPending)) {
                    return;
                }
                await list(target).catch(() => undefined);
            });
        },
    };
}
