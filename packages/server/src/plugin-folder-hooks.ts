import {type FolderInfo, type PrStatus} from '@agent-storm/common';
import {type PluginFolderHooks} from '@agent-storm/core/server';
import {check} from '@augment-vir/assert';
import {ensureError, filterMap, getObjectTypedValues, omitObjectKeys} from '@augment-vir/common';

/**
 * Each running plugin server's folder hooks, by plugin id. Kept apart from `plugin-servers.ts` so
 * folder info can read it without importing the plugin loader.
 */
const pluginFolderHooks: {
    byPluginId: Readonly<Record<string, PluginFolderHooks>>;
    orderedHooks: ReadonlyArray<PluginFolderHooks>;
} = {
    byPluginId: {},
    orderedHooks: [],
};

/** Sets the plugin's folder hooks, or removes them when `hooks` is undefined. */
export function setPluginFolderHooks({
    pluginId,
    hooks,
}: Readonly<{
    pluginId: string;
    hooks: PluginFolderHooks | undefined;
}>) {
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
    pluginFolderHooks.orderedHooks = getObjectTypedValues(byPluginId);
}

/** The branch's PR status after every running plugin's `overridePrStatus`, in turn. */
export async function applyPluginPrStatusOverrides({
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
    return await pluginFolderHooks.orderedHooks.reduce((statusRead, hooks) => {
        const {overridePrStatus} = hooks;
        if (!overridePrStatus) {
            return statusRead;
        }
        return statusRead.then((status) => {
            return overridePrStatus.call(hooks, {
                ...branch,
                prStatus: status,
            });
        });
    }, Promise.resolve(prStatus));
}

/** Whether any running plugin's `isFolderBusy` is true for the folder. */
export async function isFolderBusyInPlugins(folder: string) {
    const checks = filterMap(
        pluginFolderHooks.orderedHooks,
        (hooks) => {
            try {
                const result = hooks.isFolderBusy?.(folder);
                return result == undefined ? undefined : Promise.resolve(result);
            } catch (error) {
                return Promise.reject(ensureError(error));
            }
        },
        check.isDefined,
    );
    return checks.length > 0 && (await Promise.all(checks)).some(Boolean);
}

/** The first running plugin's answer for the folder's watch mode, or `fallback` when none has one. */
export function readPluginWatchMode({
    folder,
    fallback,
}: Readonly<{
    folder: string;
    fallback: FolderInfo['watchMode'];
}>) {
    for (const hooks of pluginFolderHooks.orderedHooks) {
        const watchMode = hooks.readWatchMode?.(folder);
        if (watchMode != undefined) {
            return watchMode;
        }
    }
    return fallback;
}
