import {PrStatus} from '@agent-storm/common';
import {type PluginFolderHooks, type PrStatusOverride} from '@agent-storm/core/server';
import {check} from '@augment-vir/assert';
import {
    ensureError,
    getObjectTypedValues,
    mapEnumToObject,
    mapObjectValuesSync,
    omitObjectKeys,
} from '@augment-vir/common';

/**
 * Each running plugin server's folder hooks, by plugin id. Kept apart from `plugin-servers.ts` so
 * folder info can read it without importing the plugin loader.
 */
const pluginFolderHooks: {
    byPluginId: Readonly<Record<string, PluginFolderHooks>>;
    byMethod: Readonly<Record<keyof PluginFolderHooks, ReadonlyArray<PluginFolderHooks>>>;
} = {
    byPluginId: {},
    byMethod: {
        overridePrStatus: [],
        readWatchMode: [],
        setWatchMode: [],
        isFolderBusy: [],
        archiveRepoThreads: [],
        moveRepoThreads: [],
    },
};

/** Sets the plugin's folder hooks, or removes them when `hooks` is undefined. */
export function setPluginFolderHooks({
    pluginId,
    hooks,
}: Readonly<{
    pluginId: string;
    hooks: PluginFolderHooks | undefined;
}>) {
    if (!hooks && !Object.hasOwn(pluginFolderHooks.byPluginId, pluginId)) {
        return;
    }
    const others = omitObjectKeys(pluginFolderHooks.byPluginId, [
        pluginId,
    ]);
    const byPluginId = hooks
        ? {
              ...others,
              [pluginId]: hooks,
          }
        : others;
    pluginFolderHooks.byPluginId = byPluginId;
    const orderedHooks = getObjectTypedValues(byPluginId);
    pluginFolderHooks.byMethod = mapObjectValuesSync(pluginFolderHooks.byMethod, (method) => {
        return orderedHooks.filter((hooks) => method in hooks);
    });
}

/** Each promise sits in an object because `mapEnumToObject` would await a table of bare promises. */
const initialPrStatusOverrides = mapEnumToObject(PrStatus, (prStatus) => {
    const override: PrStatusOverride = Object.freeze({
        prStatus,
    });
    return {
        override,
        promise: Promise.resolve(override),
    };
});

function toPrStatusOverride(result: PrStatus | PrStatusOverride, previous: PrStatusOverride) {
    if (check.isString(result)) {
        return result === previous.prStatus ? previous : initialPrStatusOverrides[result].override;
    }
    return result;
}

/** The branch's PR status after every running plugin's `overridePrStatus`, in turn. */
export function applyPluginPrStatusOverrides({
    prStatus,
    ...branch
}: Readonly<{
    prStatus: PrStatus;
    folder: string;
    owner: string;
    repoName: string;
    branchName: string;
    url?: string | undefined;
}>) {
    const overrides = pluginFolderHooks.byMethod.overridePrStatus;
    if (!overrides.length) {
        return initialPrStatusOverrides[prStatus].override;
    }
    let statusRead: Promise<PrStatusOverride> | undefined;
    for (const hooks of overrides) {
        const {overridePrStatus} = hooks;
        if (overridePrStatus) {
            statusRead = (statusRead || initialPrStatusOverrides[prStatus].promise).then(
                async (current) => {
                    const next = await overridePrStatus.call(hooks, {
                        ...branch,
                        prStatus: current.prStatus,
                    });
                    return toPrStatusOverride(next, current);
                },
            );
        }
    }
    return statusRead || initialPrStatusOverrides[prStatus].override;
}

const idleFolderResult = Promise.resolve(false);

/** Whether any running plugin's `isFolderBusy` is true for the folder. */
export function isFolderBusyInPlugins(folder: string) {
    let isBusy = false;
    /**
     * Created on the first hook that answers asynchronously or throws, so a sync poll allocates
     * none.
     */
    let pendingChecks: Promise<boolean>[] | undefined;
    for (const hooks of pluginFolderHooks.byMethod.isFolderBusy) {
        try {
            const result = hooks.isFolderBusy?.(folder);
            if (check.isBoolean(result)) {
                isBusy ||= result;
            } else if (result != undefined) {
                pendingChecks ||= [];
                pendingChecks.push(Promise.resolve(result));
            }
        } catch (error) {
            pendingChecks ||= [];
            pendingChecks.push(Promise.reject(ensureError(error)));
        }
    }
    if (pendingChecks) {
        return Promise.all(pendingChecks).then((results) => results.some(Boolean) || isBusy);
    }
    return isBusy ? Promise.resolve(true) : idleFolderResult;
}

export async function archiveRepoThreads(repoPath: string) {
    const hooks = pluginFolderHooks.byMethod.archiveRepoThreads;
    if (!hooks.length) {
        throw new Error('The Build plugin must be running to hide a folder.');
    }
    await Promise.all(hooks.map(async (hook) => await hook.archiveRepoThreads?.(repoPath)));
}

/** Moves the repo's threads to `to` in every running plugin that has them. */
export async function moveRepoThreads(params: Readonly<{from: string; to: string}>) {
    await Promise.all(
        pluginFolderHooks.byMethod.moveRepoThreads.map(
            async (hook) => await hook.moveRepoThreads?.(params),
        ),
    );
}

/** Turns the folder's watch mode on or off through the first running plugin that has it. */
export async function setPluginWatchMode(params: Readonly<{folder: string; isEnabled: boolean}>) {
    for (const hooks of pluginFolderHooks.byMethod.setWatchMode) {
        const setWatchMode = hooks.setWatchMode;
        if (setWatchMode) {
            await setWatchMode.call(hooks, params);
            return;
        }
    }
    throw new Error('No running plugin has watch mode. Turn on the Review plugin.');
}

/** Captures the Watch hooks for a folder response. Each folder uses the first answer. */
export function createPluginWatchModeReader() {
    const watchHooks = pluginFolderHooks.byMethod.readWatchMode;
    if (!watchHooks.length) {
        return undefined;
    }
    return function readWatchMode(folder: string) {
        for (const hooks of watchHooks) {
            const watchMode = hooks.readWatchMode?.(folder);
            if (watchMode != undefined) {
                return watchMode;
            }
        }
        return undefined;
    };
}
