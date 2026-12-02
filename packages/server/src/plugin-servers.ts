import {
    type AnyPluginApiDefinition,
    buildPluginOnboardingStepId,
    type pluginEventsWebSocket,
    type PublicUser,
} from '@agent-storm/common';
import {
    type AnyPluginServerDefinition,
    type PluginEventAudience,
    type PluginServerHost,
    type RunningPluginServer,
} from '@agent-storm/core/server';
import {check} from '@augment-vir/assert';
import {
    extractErrorMessage,
    getObjectTypedEntries,
    log,
    mapObjectValues,
    type MaybePromise,
} from '@augment-vir/common';
import {type WebSocketHostMessageType} from '@rest-vir/api';
import {tracePerfSpan} from 'agent-storm-util';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {assertValidShape, checkValidShape, defineShape, unknownShape} from 'object-shape-tester';
import {pluginDataDir, pluginTempDir} from './file-paths.js';
import {setPluginFolderHooks} from './plugin-folder-hooks.js';
import {pluginServerHost} from './plugin-server-host.js';
import {listenToPluginChanges, readActivePluginServers} from './plugins.js';
import {runAsUser} from './request-user.js';

/**
 * Same as {@link pluginServerHost}, but each method's promise is timed as a `host.<method>` span of
 * the current perf trace. Methods that don't return a promise return as they are.
 */
const tracedPluginServerHost = mapObjectValues(pluginServerHost, (name, value) => {
    if (!check.isFunction(value)) {
        return value;
    }
    return (...args: unknown[]) => {
        const result: unknown = Reflect.apply(value, pluginServerHost, args);
        return check.isPromise(result) ? tracePerfSpan(`host.${name}`, () => result) : result;
    };
}) satisfies Record<keyof PluginServerHost, unknown> as PluginServerHost;

/** One plugin's started server part, or why it didn't start. */
type PluginServerStart = Readonly<{
    serverHash: string;
    /** Its manifest's `dependencies` and `optionalDependencies`, which stop only after it. */
    dependencies: ReadonlyArray<string>;
    running: Promise<
        Readonly<
            | {
                  api: AnyPluginApiDefinition;
                  server: RunningPluginServer<AnyPluginApiDefinition>;
                  problem?: undefined;
              }
            | {
                  api?: undefined;
                  server?: undefined;
                  problem: string;
              }
        >
    >;
}>;

/** Sends a plugin's event to the open windows `audience` allows, or to all of them without one. */
export type SendPluginEvent = (
    params: Readonly<{
        message: WebSocketHostMessageType<typeof pluginEventsWebSocket>;
        audience: PluginEventAudience | undefined;
    }>,
) => void;

const pluginServers: {
    starts: Readonly<Record<string, PluginServerStart>>;
    /** Runs one sync at a time, so a plugin is never started twice. */
    sync: Promise<void>;
    /** Plugins whose server part stopped, until the sync stopping them starts their new copy. */
    stoppedIds: ReadonlyArray<string>;
    sendEvent: SendPluginEvent | undefined;
} = {
    starts: {},
    sync: Promise.resolve(),
    stoppedIds: [],
    sendEvent: undefined,
};

const serverModuleShape = defineShape({
    default: unknownShape(),
});

const serverDefinitionShape = defineShape({
    api: {
        pluginId: '',
    },
    start: unknownShape(),
});

async function importPluginServer({
    pluginId,
    serverPath,
    serverHash,
}: Readonly<{
    pluginId: string;
    serverPath: string;
    serverHash: string;
}>) {
    /** Node keeps every module it imported, so a new hash is the only way to load new code. */
    const module: unknown = await import(
        `${pathToFileURL(serverPath).href}?serverHash=${serverHash}`
    );
    const definition = checkValidShape(module, serverModuleShape) ? module.default : undefined;
    if (
        !checkValidShape(definition, serverDefinitionShape) ||
        definition.api.pluginId !== pluginId
    ) {
        throw new Error(`Its server entry's default export isn't a server for '${pluginId}'.`);
    }
    return definition satisfies object as AnyPluginServerDefinition;
}

/**
 * Whether `pluginId` reaches `targetId` through the dependencies of the started plugins. The return
 * type is annotated because the recursion keeps TypeScript from inferring it.
 */
function dependsOn({
    pluginId,
    targetId,
    visited,
}: Readonly<{
    pluginId: string;
    targetId: string;
    visited: ReadonlyArray<string>;
}>): boolean {
    const dependencies = pluginServers.starts[pluginId]?.dependencies || [];
    return dependencies.some((dependencyId) => {
        return (
            dependencyId === targetId ||
            (!visited.includes(dependencyId) &&
                dependsOn({
                    pluginId: dependencyId,
                    targetId,
                    visited: [
                        ...visited,
                        dependencyId,
                    ],
                }))
        );
    });
}

type ActivePluginServer = Awaited<ReturnType<typeof readActivePluginServers>>[number];

async function readStartedExports(pluginId: string) {
    const start = pluginServers.starts[pluginId];
    return start && !pluginServers.stoppedIds.includes(pluginId)
        ? (await start.running).server?.exports
        : undefined;
}

/**
 * The dependency's `exports`, once it finishes starting or a queued sync finishes restarting it.
 * Undefined when it isn't running and no queued sync starts it. The return type is annotated
 * because the recursion keeps TypeScript from inferring it.
 */
async function waitForPluginExports({
    pluginId,
    dependencyId,
}: Readonly<{
    pluginId: string;
    dependencyId: string;
}>): Promise<unknown> {
    /** Each waits for the other to start, so neither ever would. */
    if (
        dependsOn({
            pluginId: dependencyId,
            targetId: pluginId,
            visited: [],
        })
    ) {
        throw new Error(`Plugins '${pluginId}' and '${dependencyId}' depend on each other.`);
    } else if (
        pluginServers.starts[dependencyId] &&
        !pluginServers.stoppedIds.includes(dependencyId)
    ) {
        return await readStartedExports(dependencyId);
    }
    const sync = pluginServers.sync;
    await sync;
    return pluginServers.sync === sync
        ? await readStartedExports(dependencyId)
        : await waitForPluginExports({
              pluginId,
              dependencyId,
          });
}

function startPluginServer(plugin: ActivePluginServer): PluginServerStart {
    return {
        serverHash: plugin.serverHash,
        dependencies: [
            ...plugin.dependencies,
            ...plugin.optionalDependencies,
        ],
        running: (async () => {
            try {
                const definition = await importPluginServer(plugin);
                const dataDir = join(pluginDataDir, plugin.pluginId);
                const tempDir = join(pluginTempDir, plugin.pluginId);
                await Promise.all(
                    [
                        dataDir,
                        tempDir,
                    ].map(async (dir) => {
                        await mkdir(dir, {
                            recursive: true,
                        });
                    }),
                );
                const server = await definition.start({
                    dataDir,
                    tempDir,
                    host: tracedPluginServerHost,
                    async waitForPlugin(key) {
                        if (
                            !plugin.dependencies.includes(key.pluginId) &&
                            !plugin.optionalDependencies.includes(key.pluginId)
                        ) {
                            throw new Error(
                                `Plugin '${plugin.pluginId}' waited for plugin '${key.pluginId}', which its manifest's dependencies and optionalDependencies don't list.`,
                            );
                        }
                        /**
                         * The dependency's `exports` are typed only by its key, which its server
                         * part's `satisfies` checks against.
                         */
                        return (await waitForPluginExports({
                            pluginId: plugin.pluginId,
                            dependencyId: key.pluginId,
                        })) satisfies unknown as typeof key.exportsType;
                    },
                    emit(event, data, audience) {
                        assertValidShape(data, definition.api.events[event]);
                        pluginServers.sendEvent?.({
                            message: {
                                pluginId: plugin.pluginId,
                                event,
                                data,
                            },
                            audience,
                        });
                    },
                });
                setPluginFolderHooks({
                    pluginId: plugin.pluginId,
                    hooks: server.folderHooks,
                });
                return {
                    api: definition.api,
                    server,
                };
            } catch (error) {
                log.error(
                    `Plugin '${plugin.pluginId}' server failed to start: ${extractErrorMessage(error)}`,
                );
                return {
                    problem: extractErrorMessage(error),
                };
            }
        })(),
    };
}

async function stopPluginServer({
    pluginId,
    start,
}: Readonly<{
    pluginId: string;
    start: PluginServerStart;
}>) {
    setPluginFolderHooks({
        pluginId,
        hooks: undefined,
    });
    pluginServers.stoppedIds = [
        ...pluginServers.stoppedIds,
        pluginId,
    ];
    try {
        await (await start.running).server?.stop?.();
    } catch (error) {
        log.error(`Plugin '${pluginId}' server failed to stop: ${extractErrorMessage(error)}`);
    }
}

/**
 * Stops the started plugins with ids in `pluginIds`, each only after every one of them that depends
 * on it, so a plugin's `stop` can still use its dependencies' `exports`.
 */
async function stopPluginServersInOrder(pluginIds: ReadonlyArray<string>) {
    const leaves = pluginIds.filter((pluginId) => {
        return !pluginIds.some((otherId) => {
            return pluginServers.starts[otherId]?.dependencies.includes(pluginId);
        });
    });
    /** Ids left in a dependency cycle stop together. */
    const wave = leaves.length ? leaves : pluginIds;
    await Promise.all(
        wave.map(async (pluginId) => {
            const start = pluginServers.starts[pluginId];
            if (start) {
                await stopPluginServer({
                    pluginId,
                    start,
                });
            }
        }),
    );
    const remaining = pluginIds.filter((pluginId) => !wave.includes(pluginId));
    if (remaining.length) {
        await stopPluginServersInOrder(remaining);
    }
}

/**
 * Stops each server part whose plugin stopped running or whose files changed, then starts each
 * active plugin's that isn't running. A plugin whose dependency restarts keeps running: its
 * `waitForPlugin` calls wait out the restart.
 */
async function syncPluginServers() {
    const active = await readActivePluginServers();
    const staleIds = Object.entries(pluginServers.starts)
        .filter(
            ([
                pluginId,
                start,
            ]) => {
                return !active.some((plugin) => {
                    return plugin.pluginId === pluginId && plugin.serverHash === start.serverHash;
                });
            },
        )
        .map(([pluginId]) => pluginId);
    await stopPluginServersInOrder(staleIds);
    const kept = Object.entries(pluginServers.starts).filter(
        ([pluginId]) => !staleIds.includes(pluginId),
    );
    pluginServers.starts = Object.fromEntries([
        ...kept,
        ...active
            .filter((plugin) => !kept.some(([pluginId]) => pluginId === plugin.pluginId))
            .map((plugin) => {
                return [
                    plugin.pluginId,
                    startPluginServer(plugin),
                ] as const;
            }),
    ]);
    pluginServers.stoppedIds = [];
}

function queuePluginServerSync() {
    pluginServers.sync = pluginServers.sync.then(syncPluginServers).catch((error: unknown) => {
        log.error(`Plugin servers failed to sync: ${extractErrorMessage(error)}`);
    });
    return pluginServers.sync;
}

/** Starts every active plugin's server part, and keeps them in step with the plugins from then on. */
export async function startPluginServers(sendEvent: SendPluginEvent) {
    pluginServers.sendEvent = sendEvent;
    listenToPluginChanges(() => {
        void queuePluginServerSync();
    });
    await queuePluginServerSync();
}

/** Every running plugin's setup steps, once each active plugin has finished starting. */
export async function readPluginOnboardingSteps() {
    await pluginServers.sync;
    const stepsByPlugin = await Promise.all(
        getObjectTypedEntries(pluginServers.starts).map(
            async ([
                pluginId,
                start,
            ]) => {
                return getObjectTypedEntries(
                    (await start.running).server?.onboardingSteps || {},
                ).map(
                    ([
                        name,
                        step,
                    ]) => {
                        return {
                            id: buildPluginOnboardingStepId({
                                pluginId,
                                name,
                            }),
                            isDone: step.isDone,
                        };
                    },
                );
            },
        ),
    );
    return stepsByPlugin.flat();
}

/** Stops every plugin's server part, for the app shutting down. */
export async function stopPluginServers() {
    await pluginServers.sync;
    await stopPluginServersInOrder(Object.keys(pluginServers.starts));
    pluginServers.starts = {};
}

/** Answers one call of a plugin's API, checking the request and the response against its shapes. */
export async function callPluginServer({
    pluginId,
    call,
    request,
    user,
}: Readonly<{
    pluginId: string;
    call: string;
    request: unknown;
    /** Who is making the call. Undefined for the server's own calls. */
    user: Readonly<PublicUser> | undefined;
}>) {
    const running = await tracePerfSpan('wait for plugin server', async () => {
        await pluginServers.sync;
        const start = pluginServers.starts[pluginId];
        return start ? await start.running : undefined;
    });
    if (!running?.server) {
        throw new Error(
            [
                `Plugin '${pluginId}' has no running server part`,
                running?.problem ? `: ${running.problem}` : '.',
            ].join(''),
        );
    }
    const callDefinition = running.api.calls[call];
    const handler: ((request: unknown) => MaybePromise<unknown>) | undefined =
        running.server.calls[call];
    if (!callDefinition || !handler) {
        throw new Error(`Plugin '${pluginId}' has no call '${call}'.`);
    }
    assertValidShape(request, callDefinition.requestShape);
    const response = await runAsUser(user, async () => await handler(request));
    await tracePerfSpan('check response shape', () => {
        assertValidShape(response, callDefinition.responseShape);
    });
    return response;
}
