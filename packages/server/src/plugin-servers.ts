import {
    buildPluginOnboardingStepId,
    getMemberAccess,
    isPluginAllowed,
    UserRole,
    type AnyPluginApiDefinition,
    type OwnerAudience,
    type pluginEventsWebSocket,
    type PublicUser,
    type UserAccess,
} from '@agent-storm/common';
import {
    type AnyPluginServerDefinition,
    type PluginServerHost,
    type RunningPluginServer,
} from '@agent-storm/core/server';
import {check} from '@augment-vir/assert';
import {
    arrayToObject,
    extractErrorMessage,
    filterMap,
    getObjectTypedEntries,
    getObjectTypedKeys,
    log,
    mapObjectValues,
    omitObjectKeys,
    typedObjectFromEntries,
    type MaybePromise,
} from '@augment-vir/common';
import {type WebSocketHostMessageType} from '@rest-vir/api';
import {tracePerfPromise, traceSyncPerfSpan} from 'agent-storm-util';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {assertValidShape, checkValidShape, defineShape, unknownShape} from 'object-shape-tester';
import {isRequestAllowed} from './access.js';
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
    const spanName = `host.${name}`;
    return (...args: unknown[]) => {
        const result: unknown = Reflect.apply(value, pluginServerHost, args);
        return check.isPromise(result) ? tracePerfPromise(spanName, result) : result;
    };
}) satisfies Record<keyof PluginServerHost, unknown> as PluginServerHost;

/** One plugin's started server part, or why it didn't start. */
type PluginServerStart = Readonly<{
    manifest: ActivePluginServer['manifest'];
    serverHash: string;
    /** Its manifest's `dependencies` and `optionalDependencies`, which stop only after it. */
    dependencies: ReadonlyArray<string>;
    readRunning: () => MaybePromise<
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
        audience: OwnerAudience | undefined;
    }>,
) => void;

const idlePluginSync = Promise.resolve();

const pluginServers: {
    starts: Readonly<Record<string, PluginServerStart>>;
    /** Runs one sync at a time, so a plugin is never started twice. */
    sync: Promise<void>;
    /** Plugins whose server part stopped, until the sync stopping them starts their new copy. */
    stoppedIds: ReadonlyArray<string>;
    sendEvent: SendPluginEvent | undefined;
    /** Each starting plugin's last `setStartupStatus`, by plugin id. */
    startupStatuses: Readonly<Record<string, string>>;
} = {
    starts: {},
    sync: idlePluginSync,
    stoppedIds: [],
    sendEvent: undefined,
    startupStatuses: {},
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

/** Whether `pluginId` reaches `targetId` through the dependencies of the started plugins. */
function dependsOn({
    pluginId,
    targetId,
}: Readonly<{
    pluginId: string;
    targetId: string;
}>) {
    const visited = new Set([pluginId]);
    /** A Set iterator visits entries added while the loop is running. */
    for (const currentId of visited) {
        for (const dependencyId of pluginServers.starts[currentId]?.dependencies || []) {
            if (dependencyId === targetId) {
                return true;
            }
            visited.add(dependencyId);
        }
    }
    return false;
}

type ActivePluginServer = Awaited<ReturnType<typeof readActivePluginServers>>[number];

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
        })
    ) {
        throw new Error(`Plugins '${pluginId}' and '${dependencyId}' depend on each other.`);
    }
    const start = pluginServers.starts[dependencyId];
    if (start && !pluginServers.stoppedIds.includes(dependencyId)) {
        const running = start.readRunning();
        return (check.isPromise(running) ? await running : running).server?.exports;
    } else if (pluginServers.sync === idlePluginSync) {
        return undefined;
    } else {
        await pluginServers.sync;
        return await waitForPluginExports({
            pluginId,
            dependencyId,
        });
    }
}

async function startPluginServer(plugin: ActivePluginServer) {
    try {
        const definition = await importPluginServer(plugin);
        const dataDir = join(pluginDataDir, plugin.pluginId);
        const tempDir = join(pluginTempDir, plugin.pluginId);
        await Promise.all([
            mkdir(dataDir, {
                recursive: true,
            }),
            mkdir(tempDir, {
                recursive: true,
            }),
        ]);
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
                 * The dependency's `exports` are typed only by its key, which its server part's
                 * `satisfies` checks against.
                 */
                return (await waitForPluginExports({
                    pluginId: plugin.pluginId,
                    dependencyId: key.pluginId,
                })) satisfies unknown as typeof key.exportsType;
            },
            setStartupStatus(status) {
                if (pluginServers.startupStatuses[plugin.pluginId] !== status) {
                    pluginServers.startupStatuses = {
                        ...pluginServers.startupStatuses,
                        [plugin.pluginId]: status,
                    };
                }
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
    } finally {
        if (Object.hasOwn(pluginServers.startupStatuses, plugin.pluginId)) {
            pluginServers.startupStatuses = omitObjectKeys(pluginServers.startupStatuses, [
                plugin.pluginId,
            ]);
        }
    }
}

const startupStatusRows: {
    snapshot: typeof pluginServers.startupStatuses;
    rows: {pluginId: string; status: string}[];
} = {
    snapshot: pluginServers.startupStatuses,
    rows: [],
};

/** Each starting plugin's last `setStartupStatus`. */
export function readPluginStartupStatuses() {
    const snapshot = pluginServers.startupStatuses;
    if (snapshot !== startupStatusRows.snapshot) {
        startupStatusRows.rows = getObjectTypedEntries(snapshot).map(
            ([
                pluginId,
                status,
            ]) => {
                return {
                    pluginId,
                    status,
                };
            },
        );
        startupStatusRows.snapshot = snapshot;
    }
    return startupStatusRows.rows;
}

function createPluginServerStart(plugin: ActivePluginServer): PluginServerStart {
    /** Swapped for the settled result so `readRunning` callers skip an await once it's up. */
    let running: ReturnType<PluginServerStart['readRunning']> = startPluginServer(plugin).then(
        (result) => {
            running = result;
            return result;
        },
    );
    return {
        serverHash: plugin.serverHash,
        manifest: plugin.manifest,
        dependencies: [
            ...plugin.dependencies,
            ...plugin.optionalDependencies,
        ],
        readRunning() {
            return running;
        },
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
        await (await start.readRunning()).server?.stop?.();
    } catch (error) {
        log.error(`Plugin '${pluginId}' server failed to stop: ${extractErrorMessage(error)}`);
    }
}

/**
 * Stops the started plugins with ids in `pluginIds`, each only after every one of them that depends
 * on it, so a plugin's `stop` can still use its dependencies' `exports`.
 */
async function stopPluginServersInOrder(pluginIds: ReadonlyArray<string>) {
    if (!pluginIds.length) {
        return;
    }
    const dependencyIds = new Set<string>();
    pluginIds.forEach((pluginId) => {
        pluginServers.starts[pluginId]?.dependencies.forEach((dependencyId) => {
            dependencyIds.add(dependencyId);
        });
    });
    const leaves = pluginIds.filter((pluginId) => !dependencyIds.has(pluginId));
    /** Ids left in a dependency cycle stop together. */
    const wave = leaves.length ? leaves : pluginIds;
    await Promise.all(
        filterMap(
            wave,
            (pluginId) => {
                const start = pluginServers.starts[pluginId];
                return start
                    ? stopPluginServer({
                          pluginId,
                          start,
                      })
                    : undefined;
            },
            check.isDefined,
        ),
    );
    if (wave.length < pluginIds.length) {
        await stopPluginServersInOrder(pluginIds.filter((pluginId) => dependencyIds.has(pluginId)));
    }
}

/**
 * Stops each server part whose plugin stopped running or whose files changed, then starts each
 * active plugin's that isn't running. A plugin whose dependency restarts keeps running: its
 * `waitForPlugin` calls wait out the restart.
 */
async function syncPluginServers() {
    const active = await readActivePluginServers();
    const activeHashes = new Map<string, string>();
    active.forEach(({pluginId, serverHash}) => {
        activeHashes.set(pluginId, serverHash);
    });
    const startedIds = getObjectTypedKeys(pluginServers.starts);
    const staleIds = startedIds.filter((pluginId) => {
        return activeHashes.get(pluginId) !== pluginServers.starts[pluginId]?.serverHash;
    });
    if (staleIds.length || activeHashes.size !== startedIds.length) {
        await stopPluginServersInOrder(staleIds);
        const staleIdSet = staleIds.length ? new Set(staleIds) : undefined;
        const kept = staleIdSet
            ? typedObjectFromEntries(
                  getObjectTypedEntries(pluginServers.starts).filter(
                      ([pluginId]) => !staleIdSet.has(pluginId),
                  ),
              )
            : pluginServers.starts;
        pluginServers.starts = {
            ...kept,
            ...arrayToObject(active, (plugin) => {
                return Object.hasOwn(kept, plugin.pluginId)
                    ? undefined
                    : {
                          key: plugin.pluginId,
                          value: createPluginServerStart(plugin),
                      };
            }),
        };
    }
    pluginServers.stoppedIds = [];
}

function queuePluginServerSync() {
    const sync = pluginServers.sync
        .then(syncPluginServers)
        .catch((error: unknown) => {
            log.error(`Plugin servers failed to sync: ${extractErrorMessage(error)}`);
        })
        .finally(() => {
            if (pluginServers.sync === sync) {
                pluginServers.sync = idlePluginSync;
            }
        });
    pluginServers.sync = sync;
    return sync;
}

/** Starts every active plugin's server part, and keeps them in step with the plugins from then on. */
export async function startPluginServers(sendEvent: SendPluginEvent) {
    pluginServers.sendEvent = sendEvent;
    listenToPluginChanges(() => {
        void queuePluginServerSync();
    });
    await queuePluginServerSync();
}

async function collectPluginOnboardingSteps(starts: typeof pluginServers.starts) {
    const pluginIds = getObjectTypedKeys(starts);
    const startupResults = pluginIds.map((pluginId) => starts[pluginId]?.readRunning());
    const running = startupResults.every(check.isNotPromiseLike)
        ? startupResults
        : await Promise.all(startupResults.map((result) => Promise.resolve(result)));
    const steps: {
        id: ReturnType<typeof buildPluginOnboardingStepId>;
        isDone: NonNullable<
            RunningPluginServer<AnyPluginApiDefinition>['onboardingSteps']
        >[string]['isDone'];
    }[] = [];
    pluginIds.forEach((pluginId, index) => {
        const onboardingSteps = running[index]?.server?.onboardingSteps;
        if (onboardingSteps) {
            getObjectTypedEntries(onboardingSteps).forEach(
                ([
                    name,
                    {isDone},
                ]) => {
                    steps.push({
                        id: buildPluginOnboardingStepId({
                            pluginId,
                            name,
                        }),
                        isDone,
                    });
                },
            );
        }
    });
    return steps;
}

const onboardingStepsByStarts = new WeakMap<
    typeof pluginServers.starts,
    MaybePromise<Awaited<ReturnType<typeof collectPluginOnboardingSteps>>>
>();
const onboardingStepsBySync = new WeakMap<
    typeof pluginServers.sync,
    ReturnType<typeof collectPluginOnboardingSteps>
>();

function readCurrentPluginOnboardingSteps() {
    const starts = pluginServers.starts;
    const cached = onboardingStepsByStarts.get(starts);
    if (cached) {
        return cached;
    }
    const reading = collectPluginOnboardingSteps(starts).then((steps) => {
        onboardingStepsByStarts.set(starts, steps);
        return steps;
    });
    onboardingStepsByStarts.set(starts, reading);
    return reading;
}

/** Every running plugin's setup steps, once each active plugin has finished starting. */
export function readPluginOnboardingSteps() {
    const sync = pluginServers.sync;
    if (sync === idlePluginSync) {
        return readCurrentPluginOnboardingSteps();
    }
    const pending = onboardingStepsBySync.get(sync);
    if (pending) {
        return pending;
    }
    const reading = sync.then(readCurrentPluginOnboardingSteps);
    onboardingStepsBySync.set(sync, reading);
    return reading;
}

/** Stops every plugin's server part, for the app shutting down. */
export async function stopPluginServers() {
    await pluginServers.sync;
    await stopPluginServersInOrder(Object.keys(pluginServers.starts));
    pluginServers.starts = {};
}

const pluginStartupReadsBySync = new WeakMap<
    typeof pluginServers.sync,
    Map<string, Promise<Awaited<ReturnType<PluginServerStart['readRunning']>> | undefined>>
>();

function readRunningPlugin(pluginId: string) {
    return Object.hasOwn(pluginServers.starts, pluginId)
        ? pluginServers.starts[pluginId]?.readRunning()
        : undefined;
}

function readPluginStartup(pluginId: string) {
    const sync = pluginServers.sync;
    if (sync === idlePluginSync) {
        return readRunningPlugin(pluginId);
    }
    const isRegistered = Object.hasOwn(pluginServers.starts, pluginId);
    let pendingById = isRegistered ? pluginStartupReadsBySync.get(sync) : undefined;
    if (isRegistered && !pendingById) {
        pendingById = new Map();
        pluginStartupReadsBySync.set(sync, pendingById);
    }
    const pending = pendingById?.get(pluginId);
    if (pending) {
        return pending;
    }
    const reading = sync.then(() => readRunningPlugin(pluginId));
    pendingById?.set(pluginId, reading);
    return reading;
}

export function canUsePlugin(pluginId: string, access: Readonly<UserAccess> | undefined) {
    return (
        !access ||
        isPluginAllowed({
            manifest: pluginServers.starts[pluginId]?.manifest,
            access,
        })
    );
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
    const startup = readPluginStartup(pluginId);
    const running = check.isPromise(startup)
        ? await tracePerfPromise('wait for plugin server', startup)
        : startup;
    if (!running?.server) {
        throw new Error(
            [
                `Plugin '${pluginId}' has no running server part`,
                running?.problem ? `: ${running.problem}` : '.',
            ].join(''),
        );
    }
    const callDefinition = Object.hasOwn(running.api.calls, call)
        ? running.api.calls[call]
        : undefined;
    const handler: ((request: unknown) => MaybePromise<unknown>) | undefined = Object.hasOwn(
        running.server.calls,
        call,
    )
        ? running.server.calls[call]
        : undefined;
    if (!callDefinition || !handler) {
        throw new Error(`Plugin '${pluginId}' has no call '${call}'.`);
    } else if (callDefinition.isAdminOnly && user && user.role !== UserRole.Admin) {
        throw new Error('Only an admin can do that.');
    }
    assertValidShape(request, callDefinition.requestShape);
    const access = getMemberAccess(user);
    if (
        !canUsePlugin(pluginId, access) ||
        !isRequestAllowed({
            access,
            data: request,
            findFolderRepoPath: pluginServerHost.findFolderRepoPath,
        })
    ) {
        throw new Error('You do not have access to this plugin or folder.');
    }
    const response = await runAsUser(user, handler, request);
    traceSyncPerfSpan(
        'check response shape',
        assertValidShape,
        response,
        callDefinition.responseShape,
    );
    return response;
}
