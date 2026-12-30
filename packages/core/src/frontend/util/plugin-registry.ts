import {
    canAccessActivity,
    canAccessPane,
    getMemberAccess,
    isPluginAllowed,
    pluginCodeEndpoint,
    pluginDecisionEndpoint,
    pluginsEndpoint,
    PluginStatus,
    type PluginActivityContribution,
    type PluginDecision,
    type PluginEntry,
    type PluginManifest,
    type PluginPaneContribution,
} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {
    extractErrorMessage,
    filterMap,
    getObjectTypedEntries,
    getObjectTypedValues,
    getOrSetFromMap,
    typedObjectFromEntries,
    type MaybePromise,
    type SelectFrom,
} from '@augment-vir/common';
import {HttpMethod} from '@rest-vir/api';
import {css, html, isObservableBase, listen, Observable} from 'element-vir';
import {checkValidShape, defineShape, recordShape, unknownShape} from 'object-shape-tester';
import {
    createSizedIcon,
    LoaderAnimated24Icon,
    LucidePuzzleIcon,
    ViraButton,
    ViraIcon,
    ViraSize,
    type ViraIconSvg,
} from 'vira';
import * as coreFrontend from '../index.js';
import {fetchApi} from './api-client.js';
import {readLoginState} from './auth.js';
import {reloadOnce} from './backend-watchdog.js';
import {
    defineActivity,
    noTabStateShape,
    PaneMounting,
    SettingsSection,
    type AnyActivityDefinition,
    type AnyPaneDefinition,
    type AnySettingsSectionContribution,
    type AppServices,
    type PaneDefinition,
    type PluginDefinition,
} from './plugin-api.js';
import {createPluginSettingsSection} from './plugin-settings-section.js';
import {
    pluginModulesSymbolName,
    SharedModuleName,
    sharedModulesSymbolName,
} from './shared-module-names.js';

export type PluginRegistryObservable = ReturnType<typeof createPluginRegistry>;

type PluginsResponse = Awaited<ReturnType<typeof fetchPlugins>>;

/** What a plugin adds to the app, merged across every running plugin. */
export type PluginContributions = Readonly<{
    [Key in
        | 'activities'
        | 'panes'
        | 'paneGroupExtensions'
        | 'settingsSections'
        | 'onboardingSteps'
        | 'shortcutActions'
        | 'notificationTypes'
        | 'priorityReasonSources'
        | 'folderMenuSources']-?: NonNullable<PluginDefinition[Key]>;
}>;

const emptyContributions: ReadonlyArray<never> = [];

async function fetchPlugins() {
    return await fetchApi(pluginsEndpoint, HttpMethod.Get);
}

const sharedModuleImports: Readonly<Record<SharedModuleName, () => MaybePromise<unknown>>> = {
    [SharedModuleName.ElementVir]() {
        return import('element-vir');
    },
    [SharedModuleName.Vira]() {
        return import('vira');
    },
    [SharedModuleName.Common]() {
        return import('@agent-storm/common');
    },
    [SharedModuleName.CoreFrontend]() {
        return coreFrontend;
    },
};

const sharedModulesExposure: {
    promise: Promise<void> | undefined;
} = {
    promise: undefined,
};

/**
 * Hands the app's own copy of each shared package to plugins. Run only once one loads, since it
 * pulls in all of vira, icons included.
 */
function exposeSharedModules() {
    sharedModulesExposure.promise ||= Promise.all(
        getObjectTypedValues(SharedModuleName).map(async (name) => {
            return [
                name,
                await sharedModuleImports[name](),
            ] as const;
        }),
    ).then((entries) => {
        Reflect.set(
            globalThis,
            Symbol.for(sharedModulesSymbolName),
            typedObjectFromEntries(entries),
        );
    });
    return sharedModulesExposure.promise;
}

function listIds(entries: ReadonlyArray<Readonly<{id: string}>> | undefined) {
    /** Sorts the fresh mapped array in place, which `toSorted` would copy again. */
    return (entries || []).map((entry) => entry.id).sort();
}

/** Takes `isStartedWithApp` so the activities are not first mapped to a copy with that field. */
function listActivities<
    const Activity extends Readonly<
        SelectFrom<PluginActivityContribution, {id: true; isEnabledByDefault: true}>
    >,
>(
    activities: ReadonlyArray<Readonly<Activity>> | undefined,
    isStartedWithApp: (activity: Readonly<Activity>) => boolean,
) {
    return (
        activities
            ?.map((activity) => {
                return `${activity.id}:${activity.isEnabledByDefault}:${isStartedWithApp(activity)}`;
            })
            .sort() || []
    );
}

const objectShape = defineShape({});

const activityStateShape = defineShape(
    recordShape({
        keys: '',
        values: unknownShape(),
    }),
);

/**
 * The plugin a loaded module's default export defines, once it's checked against the manifest the
 * user approved, so a plugin can't add anything its manifest didn't list.
 */
function readPluginModule({
    module,
    manifest,
}: Readonly<{
    module: unknown;
    manifest: Readonly<PluginManifest>;
}>) {
    const definition =
        checkValidShape(module, objectShape) && check.hasKey(module, 'default')
            ? module.default
            : undefined;
    if (
        !checkValidShape(definition, objectShape) ||
        !check.hasKey(definition, 'id') ||
        definition.id !== manifest.id
    ) {
        throw new Error(`Its default export isn't a plugin with id '${manifest.id}'.`);
    }
    const plugin = definition satisfies object as PluginDefinition;
    const mismatches = [
        check.jsonEquals(
            listActivities(plugin.activities, (activity) => {
                return !!(activity.startWithApp || activity.findCount);
            }),
            listActivities(manifest.activities, (activity) => !!activity.isStartedWithApp),
        )
            ? ''
            : 'activities',
        check.jsonEquals(listIds(plugin.panes), listIds(manifest.panes)) ? '' : 'panes',
    ].filter(check.isTruthy);
    if (mismatches.length) {
        throw new Error(`Its ${mismatches.join(' and ')} don't match the ones its manifest lists.`);
    }
    return plugin;
}

const pluginCodeCacheName = 'agent-storm-plugin-code';
const pluginCodeCache: {opening: Promise<Cache | undefined> | undefined} = {
    opening: undefined,
};

function createPluginCodeCacheKey({
    pluginId,
    contentHash,
}: Readonly<{
    pluginId: string;
    contentHash: string;
}>) {
    return `/plugin-code/${encodeURIComponent(pluginId)}/${contentHash}`;
}

/** Undefined where the page can't use the Cache API, such as an insecure origin. */
async function openPluginCodeCache() {
    try {
        return 'caches' in globalThis ? await caches.open(pluginCodeCacheName) : undefined;
    } catch {
        return undefined;
    }
}

/** Replaces every code the cache holds for the plugin with `code`. */
async function storePluginCode({
    cache,
    pluginId,
    contentHash,
    code,
}: Readonly<{
    cache: Cache;
    pluginId: string;
    contentHash: string;
    code: string;
}>) {
    const pluginPrefix = createPluginCodeCacheKey({
        pluginId,
        contentHash: '',
    });
    const deletions: Promise<boolean>[] = [];
    (await cache.keys()).forEach((request) => {
        if (request.url.includes(pluginPrefix)) {
            deletions.push(cache.delete(request));
        }
    });
    await Promise.all(deletions);
    await cache.put(
        createPluginCodeCacheKey({
            pluginId,
            contentHash,
        }),
        new Response(code),
    );
}

/**
 * A plugin's browser entry, kept in the browser by content hash so a page load only downloads the
 * plugins whose code changed. The bundles run to megabytes, which a phone otherwise downloads on
 * every load. The server only lists a hash it serves as approved, so cached code is that code.
 */
async function readPluginCode(plugin: Readonly<PluginEntry>) {
    pluginCodeCache.opening ||= openPluginCodeCache().finally(() => {
        pluginCodeCache.opening = undefined;
    });
    const cache = await pluginCodeCache.opening;
    const cachedResponse = await cache
        ?.match(
            createPluginCodeCacheKey({
                pluginId: plugin.id,
                contentHash: plugin.contentHash,
            }),
        )
        .catch(() => undefined);
    if (cachedResponse) {
        return await cachedResponse.text();
    }
    const {code, contentHash} = await fetchApi(pluginCodeEndpoint, HttpMethod.Post, {
        requestData: {
            pluginId: plugin.id,
        },
    });
    if (cache) {
        void storePluginCode({
            cache,
            pluginId: plugin.id,
            contentHash,
            code,
        }).catch(() => undefined);
    }
    return code;
}

/** Imports a plugin's browser entry, then shares its module with the plugins that depend on it. */
async function importPlugin(plugin: Readonly<PluginEntry>) {
    const manifest = plugin.manifest;
    if (!manifest) {
        throw new Error(`Plugin '${plugin.id}' has no manifest.`);
    }
    const [
        ,
        code,
    ] = await Promise.all([
        exposeSharedModules(),
        readPluginCode(plugin),
    ]);
    const url = URL.createObjectURL(
        new Blob(
            [
                code,
            ],
            {
                type: 'text/javascript',
            },
        ),
    );
    try {
        const module: unknown = await import(/* @vite-ignore */ url);
        const definition = readPluginModule({
            module,
            manifest,
        });
        Reflect.set(globalThis, Symbol.for(pluginModulesSymbolName), {
            ...Reflect.get(globalThis, Symbol.for(pluginModulesSymbolName)),
            [plugin.id]: module,
        });
        return definition;
    } finally {
        URL.revokeObjectURL(url);
    }
}

/** Stands in for a pending plugin's activity, so its name shows and its URL still resolves. */
function createPendingActivity({
    plugin,
    contribution,
}: Readonly<{
    plugin: Readonly<PluginEntry>;
    contribution: Readonly<PluginActivityContribution>;
}>) {
    return defineActivity({
        id: contribution.id,
        label: contribution.label,
        isEnabledByDefault: true,
        mobileMenuTitle: undefined,
        sidebar: undefined,
        isKeptMounted: false,
        render({context}) {
            return html`
                <div
                    style=${css`
                        display: flex;
                        flex-direction: column;
                        align-items: flex-start;
                        gap: 12px;
                        padding: 24px;
                    `}
                >
                    <span>
                        ${contribution.label} comes from the plugin
                        ${plugin.manifest?.name || plugin.id}, which hasn't been approved to run.
                    </span>
                    <${ViraButton.assign({
                        text: 'Review plugins',
                        buttonSize: ViraSize.Small,
                    })}
                        ${listen('click', () => {
                            context.openSettings({
                                section: SettingsSection.Plugins,
                            });
                        })}
                    ></${ViraButton}>
                </div>
            `;
        },
    });
}

function renderLoader() {
    return html`
        <div
            style=${css`
                display: flex;
                justify-content: center;
                padding: 24px;
            `}
        >
            <${ViraIcon.assign({
                icon: LoaderAnimated24Icon,
            })}></${ViraIcon}>
        </div>
    `;
}

/** Stands in for an approved plugin's activity until it's shown, which loads the plugin. */
function createLazyActivity({
    contribution,
    load,
}: Readonly<{
    contribution: Readonly<PluginActivityContribution>;
    load: () => void;
}>) {
    return defineActivity({
        id: contribution.id,
        label: contribution.label,
        isEnabledByDefault: contribution.isEnabledByDefault,
        mobileMenuTitle: undefined,
        sidebar: undefined,
        isKeptMounted: false,
        render() {
            load();
            return renderLoader();
        },
    });
}

/** Stands in for an approved plugin's pane until one of its tabs is shown, which loads the plugin. */
function createLazyPane({
    contribution,
    viraModule,
    load,
}: Readonly<{
    contribution: Readonly<PluginPaneContribution>;
    /** Vira's module, holding the icon the manifest names. */
    viraModule: unknown;
    load: () => void;
}>) {
    const icon: unknown =
        contribution.icon && checkValidShape(viraModule, objectShape)
            ? Reflect.get(viraModule, contribution.icon)
            : undefined;
    return {
        id: contribution.id,
        tabStateShape: noTabStateShape,
        label() {
            return contribution.label;
        },
        newTabEntries() {
            return [
                {
                    label: contribution.label,
                    state: undefined,
                },
            ];
        },
        icon: createSizedIcon(
            checkValidShape(icon, objectShape) && check.hasKey(icon, 'svgTemplate')
                ? (icon satisfies object as ViraIconSvg)
                : LucidePuzzleIcon,
            14,
        ),
        mounting: PaneMounting.WhileDisplayed,
        isAvailable() {
            return true;
        },
        render() {
            load();
            return renderLoader();
        },
    } satisfies PaneDefinition;
}

export function indexContributionsById<const Entry extends Readonly<{id: string}>>(
    entries: ReadonlyArray<Entry>,
) {
    const byId = new Map<Entry['id'], Entry>();
    addContributionsToIndex(byId, entries);
    return byId;
}

function addContributionsToIndex<const Entry extends Readonly<{id: string}>>(
    byId: Map<Entry['id'], Entry>,
    entries: ReadonlyArray<Entry> | undefined,
) {
    entries?.forEach((entry) => {
        if (!byId.has(entry.id)) {
            byId.set(entry.id, entry);
        }
    });
}

function reuseContributionList<Contribution>({
    previous,
    next,
}: Readonly<{
    previous: ReadonlyArray<Contribution>;
    next: ReadonlyArray<Contribution>;
}>) {
    return previous.length === next.length &&
        next.every((entry, index) => entry === previous[index])
        ? previous
        : next;
}

function collectPluginSettingsSections(plugins: ReadonlyArray<PluginDefinition>) {
    const sections: AnySettingsSectionContribution[] = [];
    plugins.forEach((plugin) => {
        for (const section of plugin.settingsSections || emptyContributions) {
            sections.push(section);
        }
        if (plugin.settings) {
            sections.push(createPluginSettingsSection(plugin));
        }
    });
    return sections;
}

const isStatusPending: Readonly<Record<PluginStatus, boolean>> = {
    [PluginStatus.Active]: false,
    [PluginStatus.NeedsApproval]: true,
    [PluginStatus.Disabled]: false,
    [PluginStatus.Changed]: true,
    [PluginStatus.Blocked]: false,
    [PluginStatus.Invalid]: false,
    [PluginStatus.IncompatibleCore]: false,
    [PluginStatus.MissingDependency]: false,
};

/** Whether a plugin waits on the user's approval, so its panes and activities show disabled. */
export function isPluginPending(
    plugin: Readonly<SelectFrom<PluginEntry, {status: true; manifest: true}>>,
) {
    return !!plugin.manifest && isStatusPending[plugin.status];
}

/** One plugin's load: its code's hash, and what it defined or why it failed. */
type PluginLoad = Readonly<{
    contentHash: string;
    result: Promise<
        Readonly<
            | {
                  definition: PluginDefinition;
                  /**
                   * The hash of the code that is running. A loaded plugin keeps running its old code after
                   * its files change, so this can differ from the load's `contentHash`.
                   */
                  runningContentHash: string;
                  problem?: undefined;
              }
            | {
                  definition?: undefined;
                  problem: string;
              }
        >
    >;
}>;

/**
 * Every plugin the app runs, built-in or external: each one the server says is active, imported
 * from the server only once something requests it and only after the plugins it depends on. Until
 * then its activities and panes are stand-ins built from its manifest, which request it once shown.
 * External plugins waiting on approval add stand-ins too, which link to the Plugins settings.
 * Reloads whenever the server's plugins revision, polled with the folder list, changes.
 */
export function createPluginRegistry({
    hostPanes,
    services,
    navigate,
}: Readonly<{
    /** Panes the app itself adds, listed after every plugin's. */
    hostPanes: ReadonlyArray<AnyPaneDefinition>;
    services: AppServices;
    /** Selects `paths` in the window's URL. */
    navigate(paths: ReadonlyArray<string>): void;
}>) {
    const observable = new Observable<
        Readonly<{
            /** Undefined until the server first answers. */
            response: Readonly<PluginsResponse> | undefined;
            /** True until the server first answers. */
            isLoading: boolean;
            runningPlugins: ReadonlyArray<PluginDefinition>;
            pendingPlugins: ReadonlyArray<PluginEntry>;
            /** The stand-in activities among `contributions.activities`. */
            pendingActivityIds: ReadonlyArray<string>;
            /** The panes of pending plugins, which the new-tab menu lists disabled. */
            pendingPanes: ReadonlyArray<PluginPaneContribution>;
            /** The activities and panes standing in for plugins that haven't been requested. */
            unloadedIds: ReadonlyArray<string>;
            contributions: PluginContributions;
            /** Why an active plugin isn't running, by plugin id. */
            problems: Readonly<Record<string, string>>;
            /**
             * Plugins approved again with new code after their old code already ran. Custom elements
             * can't be redefined, so the new code runs from the window's next load.
             */
            outdatedPluginIds: ReadonlyArray<string>;
            /** Each activity's state, keyed by activity id. */
            activityStates: Readonly<Record<string, unknown>>;
            /** Changes whenever an observable in an activity's state does, to re-render the app. */
            activityStateChangeCount: number;
        }>
    >({
        /** The default deep check walks into pane shapes, whose symbol keys make it throw. */
        equalityCheck: undefined,
        defaultValue: {
            response: undefined,
            isLoading: true,
            runningPlugins: [],
            pendingPlugins: [],
            pendingActivityIds: [],
            pendingPanes: [],
            unloadedIds: [],
            contributions: {
                activities: [],
                panes: hostPanes,
                paneGroupExtensions: [],
                settingsSections: [],
                onboardingSteps: [],
                shortcutActions: [],
                notificationTypes: [],
                priorityReasonSources: [],
                folderMenuSources: [],
            },
            problems: {},
            outdatedPluginIds: [],
            activityStates: {},
            activityStateChangeCount: 0,
        },
    });
    const destroyObservable = observable.destroy.bind(observable);
    const lazyContributionsByPlugin = new WeakMap<
        Readonly<PluginEntry>,
        SelectFrom<PluginContributions, {activities: true; panes: true}>
    >();
    const pluginLoads = new Map<PluginEntry['id'], PluginLoad>();
    const tracking: {
        lastLoadRequest:
            | Readonly<{
                  revision: string | undefined;
                  isPending: boolean;
              }>
            | undefined;
        /** The latest response applied, to apply again when a plugin is requested. */
        response: Readonly<PluginsResponse> | undefined;
        lastRequestedContributionIds: ReadonlySet<string> | undefined;
        /** Drops a response a newer one overtook while its plugins loaded. Undefined after cleanup. */
        applyCount: number | undefined;
        requestedPluginIds: ReadonlySet<string>;
        isAllRequested: boolean;
        /** Each running plugin's `startWithApp` removers, by plugin id. */
        stops: Readonly<Record<string, ReadonlyArray<() => void>>>;
        /** Created once per window, so blocking and unblocking a plugin keeps its state. */
        activityStates: Readonly<Record<string, unknown>>;
        stateListenerRemovers: ReadonlyArray<() => void>;
    } = {
        lastLoadRequest: undefined,
        response: undefined,
        lastRequestedContributionIds: undefined,
        applyCount: 0,
        requestedPluginIds: new Set(),
        isAllRequested: false,
        stops: {},
        activityStates: {},
        stateListenerRemovers: [],
    };

    /**
     * Loads `plugin` once each plugin it depends on has loaded. `dependents` holds the plugins
     * waiting on this load, to fail a dependency cycle instead of waiting on it forever.
     */
    function loadPlugin({
        plugin,
        activePluginsById,
        dependents,
    }: Readonly<{
        plugin: Readonly<PluginEntry>;
        activePluginsById: ReadonlyMap<PluginEntry['id'], ReadonlyArray<PluginEntry>>;
        dependents: ReadonlyArray<string>;
    }>): PluginLoad {
        const existing = pluginLoads.get(plugin.id);
        /** A failed load is retried with the new code. A loaded one keeps running its old code. */
        const isRetry = existing && existing.contentHash !== plugin.contentHash;
        if (existing && !isRetry) {
            return existing;
        }
        const load: PluginLoad = {
            contentHash: plugin.contentHash,
            result: (existing?.result || Promise.resolve(undefined)).then(async (previous) => {
                if (previous?.definition) {
                    return previous;
                }
                if (plugin.manifest?.dependencies?.length) {
                    const dependencyProblems = await Promise.all(
                        plugin.manifest.dependencies.map(async (dependencyId) => {
                            const dependency = activePluginsById.get(dependencyId)?.[0];
                            if (dependents.includes(dependencyId)) {
                                return `It and '${dependencyId}' depend on each other.`;
                            } else if (!dependency) {
                                return `The plugin it depends on, '${dependencyId}', isn't running.`;
                            }
                            const result = await loadPlugin({
                                plugin: dependency,
                                activePluginsById,
                                dependents: [
                                    ...dependents,
                                    plugin.id,
                                ],
                            }).result;
                            return result.problem
                                ? `The plugin it depends on, '${dependencyId}', failed to load.`
                                : '';
                        }),
                    );
                    const dependencyProblem = dependencyProblems.find(check.isTruthy);
                    if (dependencyProblem) {
                        return {
                            problem: dependencyProblem,
                        };
                    }
                }
                try {
                    return {
                        definition: await importPlugin(plugin),
                        runningContentHash: plugin.contentHash,
                    };
                } catch (error) {
                    return {
                        problem: extractErrorMessage(error),
                    };
                }
            }),
        };
        pluginLoads.set(plugin.id, load);
        return load;
    }

    function ensureActivityStates(plugins: ReadonlyArray<Readonly<PluginDefinition>>) {
        let newActivities: AnyActivityDefinition[] | undefined;
        plugins.forEach(({activities}) => {
            activities?.forEach((activity) => {
                if (!Object.hasOwn(tracking.activityStates, activity.id)) {
                    newActivities ||= [];
                    newActivities.push(activity);
                }
            });
        });
        if (!newActivities) {
            return;
        }
        const created = newActivities.map((activity) => {
            return [
                activity.id,
                activity.createState?.(),
            ] as const;
        });
        tracking.activityStates = {
            ...tracking.activityStates,
            ...typedObjectFromEntries(created),
        };
        tracking.stateListenerRemovers = [
            ...tracking.stateListenerRemovers,
            ...created.flatMap(
                ([
                    ,
                    state,
                ]) => {
                    return checkValidShape(state, activityStateShape)
                        ? getObjectTypedValues(state)
                              .filter(isObservableBase)
                              .map((stateObservable) => {
                                  return stateObservable.listen(false, () => {
                                      observable.setValue({
                                          ...observable.value,
                                          activityStateChangeCount:
                                              observable.value.activityStateChangeCount + 1,
                                      });
                                  });
                              })
                        : [];
                },
            ),
        ];
    }

    /** Starts each newly running plugin's app-long work and stops each stopped plugin's. */
    function syncStarted(
        runningPluginsById: ReadonlyMap<PluginDefinition['id'], PluginDefinition>,
    ) {
        getObjectTypedEntries(tracking.stops).forEach(
            ([
                pluginId,
                stops,
            ]) => {
                if (!runningPluginsById.has(pluginId)) {
                    stops.forEach((stop) => stop());
                }
            },
        );
        tracking.stops = typedObjectFromEntries(
            Array.from(runningPluginsById.values(), ({id, activities}) => {
                return [
                    id,
                    tracking.stops[id] ||
                        (activities || []).flatMap((activity) => {
                            return (
                                activity.startWithApp?.({
                                    services,
                                    state: tracking.activityStates[activity.id],
                                    navigate(subPaths) {
                                        navigate([
                                            activity.id,
                                            ...subPaths,
                                        ]);
                                    },
                                }) || []
                            );
                        }),
                ] as const;
            }),
        );
    }

    /**
     * The plugins that run, in order, leaving out each one that reuses an id a host pane or an
     * earlier plugin already has.
     */
    function dropCollisions(candidates: ReadonlyArray<PluginDefinition>) {
        const takenIds = new Set<string>(hostPanes.map((pane) => pane.id));
        const problems = new Map<PluginDefinition['id'], string>();
        function isTaken({id}: Readonly<{id: string}>) {
            return takenIds.has(id);
        }
        const plugins = candidates.filter((plugin) => {
            const collision = isTaken(plugin)
                ? plugin.id
                : (plugin.activities?.find(isTaken) || plugin.panes?.find(isTaken))?.id;
            if (collision) {
                problems.set(plugin.id, `Another plugin already uses the id '${collision}'.`);
                return false;
            }
            takenIds.add(plugin.id);
            plugin.activities?.forEach(({id}) => {
                takenIds.add(id);
            });
            plugin.panes?.forEach(({id}) => {
                takenIds.add(id);
            });
            return true;
        });
        return {
            plugins,
            problems: typedObjectFromEntries([...problems]),
        };
    }

    async function applyResponse(response: Readonly<PluginsResponse> | undefined) {
        if (tracking.applyCount == undefined) {
            return;
        }
        const applyCount = ++tracking.applyCount;
        if (tracking.response !== response) {
            tracking.response = response;
            tracking.lastRequestedContributionIds = undefined;
        }
        const access = getMemberAccess(readLoginState().user);
        function canUseActivity({id}: Readonly<{id: string}>) {
            return canAccessActivity({
                access,
                activityId: id,
            });
        }
        function canUsePane({id}: Readonly<{id: string}>) {
            return canAccessPane({
                access,
                paneId: id,
            });
        }
        const activePlugins: PluginEntry[] = [];
        const pendingPlugins: PluginEntry[] = [];
        const requestedIds = new Set(
            tracking.isAllRequested ? undefined : tracking.requestedPluginIds,
        );
        response?.plugins.forEach((plugin) => {
            if (plugin.status !== PluginStatus.Active) {
                if (isPluginPending(plugin) && !access) {
                    pendingPlugins.push(plugin);
                }
                return;
            }
            activePlugins.push(plugin);
            if (
                tracking.isAllRequested ||
                plugin.manifest?.activities.some(
                    (activity) => activity.isStartedWithApp && canUseActivity(activity),
                )
            ) {
                requestedIds.add(plugin.id);
            }
        });
        const activePluginsById = requestedIds.size
            ? Map.groupBy(activePlugins, (plugin) => plugin.id)
            : new Map<PluginEntry['id'], PluginEntry[]>();
        if (!tracking.isAllRequested) {
            /** Set.forEach also visits IDs added during the walk. */
            requestedIds.forEach((pluginId) => {
                activePluginsById.get(pluginId)?.forEach(({manifest}) => {
                    manifest?.dependencies?.forEach((dependencyId) => {
                        requestedIds.add(dependencyId);
                    });
                });
            });
        }
        async function loadRequestedPlugin(plugin: Readonly<PluginEntry>) {
            const result = await loadPlugin({
                plugin,
                activePluginsById,
                dependents: [],
            }).result;
            return {
                plugin,
                isOutdated: !!result.definition && result.runningContentHash !== plugin.contentHash,
                ...result,
            };
        }

        const requestedLoads = [];
        let needsVira = false;
        for (const plugin of activePlugins) {
            if (requestedIds.has(plugin.id)) {
                requestedLoads.push(loadRequestedPlugin(plugin));
            } else {
                needsVira ||= !!plugin.manifest?.panes.length;
            }
        }
        const [
            loaded,
            viraModule,
        ] = await Promise.all([
            Promise.all(requestedLoads),
            needsVira ? sharedModuleImports[SharedModuleName.Vira]() : undefined,
        ]);
        if (applyCount !== tracking.applyCount) {
            return;
        } else if (loaded.some((entry) => entry.isOutdated && entry.plugin.isBuiltIn)) {
            /**
             * A built-in plugin's code only changes while running from source, when `npm start`
             * rebuilds it, so the page reloads to run the new code like it does for its own.
             */
            reloadOnce();
            return;
        }
        const outdatedPluginIds: string[] = [];
        const {plugins: eligiblePlugins, problems: collisionProblems} = dropCollisions(
            filterMap(
                loaded,
                ({definition, isOutdated, plugin}) => {
                    if (definition && isOutdated) {
                        outdatedPluginIds.push(plugin.id);
                    }
                    if (
                        !definition ||
                        !isPluginAllowed({
                            manifest: plugin.manifest,
                            access,
                        })
                    ) {
                        return undefined;
                    }
                    return access
                        ? {
                              ...definition,
                              activities: definition.activities?.filter(canUseActivity),
                              panes: definition.panes?.filter(canUsePane),
                          }
                        : definition;
                },
                check.isDefined,
            ),
        );
        const runningPlugins = reuseContributionList({
            previous: observable.value.runningPlugins,
            next: eligiblePlugins,
        });
        const runningPluginsById = indexContributionsById(runningPlugins);
        const activitiesById = new Map<AnyActivityDefinition['id'], AnyActivityDefinition>();
        const panesById = new Map<AnyPaneDefinition['id'], AnyPaneDefinition>();
        const lazyDefinitions = new Set<AnyActivityDefinition | AnyPaneDefinition>();
        activePlugins.forEach((plugin) => {
            const lazyManifest = requestedIds.has(plugin.id) ? undefined : plugin.manifest;
            if (!lazyManifest) {
                const running = runningPluginsById.get(plugin.id);
                addContributionsToIndex(activitiesById, running?.activities);
                addContributionsToIndex(panesById, running?.panes);
                return;
            }
            const lazy = getOrSetFromMap(lazyContributionsByPlugin, plugin, () => {
                function load() {
                    requestPlugins([
                        plugin.id,
                    ]);
                }
                const activities = lazyManifest.activities
                    .filter(canUseActivity)
                    .map((contribution) => {
                        return createLazyActivity({
                            contribution,
                            load,
                        });
                    });
                const panes = lazyManifest.panes.filter(canUsePane).map((contribution) => {
                    return createLazyPane({
                        contribution,
                        viraModule,
                        load,
                    });
                });
                return {
                    activities,
                    panes,
                };
            });
            addContributionsToIndex(activitiesById, lazy.activities);
            addContributionsToIndex(panesById, lazy.panes);
            lazy.activities.forEach((activity) => lazyDefinitions.add(activity));
            lazy.panes.forEach((pane) => lazyDefinitions.add(pane));
        });
        addContributionsToIndex(panesById, hostPanes);
        const activities = [...activitiesById.values()];
        const pendingActivityIds: string[] = [];
        const pendingPanes: PluginPaneContribution[] = [];
        pendingPlugins.forEach((plugin) => {
            plugin.manifest?.activities.forEach((contribution) => {
                if (activitiesById.has(contribution.id)) {
                    return;
                }
                const activity = createPendingActivity({
                    plugin,
                    contribution,
                });
                activities.push(activity);
                pendingActivityIds.push(activity.id);
            });
            plugin.manifest?.panes.forEach((contribution) => {
                if (!panesById.has(contribution.id)) {
                    pendingPanes.push(contribution);
                }
            });
        });
        ensureActivityStates(runningPlugins);
        syncStarted(runningPluginsById);
        const previous = observable.value;
        const previousContributions = previous.contributions;
        const unloadedIds: string[] = [];
        if (lazyDefinitions.size) {
            function collectUnloadedId(entry: Readonly<AnyActivityDefinition | AnyPaneDefinition>) {
                if (lazyDefinitions.has(entry)) {
                    unloadedIds.push(entry.id);
                }
            }
            activitiesById.forEach(collectUnloadedId);
            panesById.forEach(collectUnloadedId);
        }
        observable.setValue({
            ...previous,
            response,
            isLoading: false,
            runningPlugins,
            pendingPlugins,
            pendingActivityIds,
            pendingPanes,
            unloadedIds,
            contributions: {
                ...(runningPlugins === previous.runningPlugins
                    ? previousContributions
                    : {
                          paneGroupExtensions: reuseContributionList({
                              previous: previousContributions.paneGroupExtensions,
                              next: runningPlugins.flatMap(
                                  (plugin) => plugin.paneGroupExtensions || emptyContributions,
                              ),
                          }),
                          settingsSections: collectPluginSettingsSections(runningPlugins),
                          onboardingSteps: runningPlugins.flatMap(
                              (plugin) => plugin.onboardingSteps || emptyContributions,
                          ),
                          shortcutActions: runningPlugins.flatMap(
                              (plugin) => plugin.shortcutActions || emptyContributions,
                          ),
                          notificationTypes: runningPlugins.flatMap(
                              (plugin) => plugin.notificationTypes || emptyContributions,
                          ),
                          priorityReasonSources: runningPlugins.flatMap(
                              (plugin) => plugin.priorityReasonSources || emptyContributions,
                          ),
                          folderMenuSources: runningPlugins.flatMap(
                              (plugin) => plugin.folderMenuSources || emptyContributions,
                          ),
                      }),
                activities: reuseContributionList({
                    previous: previousContributions.activities,
                    next: activities,
                }),
                panes: reuseContributionList({
                    previous: previousContributions.panes,
                    next: [...panesById.values()],
                }),
            },
            problems: {
                ...typedObjectFromEntries(
                    loaded.flatMap((entry) => {
                        return entry.problem
                            ? [
                                  [
                                      entry.plugin.id,
                                      entry.problem,
                                  ] as const,
                              ]
                            : [];
                    }),
                ),
                ...collisionProblems,
            },
            outdatedPluginIds,
            activityStates: tracking.activityStates,
        });
    }

    /** Applies the latest response again, once there is one, to load what was just requested. */
    function applyRequests() {
        if (tracking.applyCount) {
            void applyResponse(tracking.response);
        }
    }

    /** Loads each plugin of `pluginIds` that isn't loaded yet, once it's active. */
    function requestPlugins(pluginIds: ReadonlyArray<string>) {
        let nextRequestedPluginIds: Set<string> | undefined;
        pluginIds.forEach((pluginId) => {
            if (!tracking.requestedPluginIds.has(pluginId)) {
                nextRequestedPluginIds ||= new Set(tracking.requestedPluginIds);
                nextRequestedPluginIds.add(pluginId);
            }
        });
        if (!nextRequestedPluginIds) {
            return;
        }
        tracking.requestedPluginIds = nextRequestedPluginIds;
        applyRequests();
    }

    async function load(revision: string | undefined) {
        let request = {
            revision,
            isPending: true,
        };
        tracking.lastLoadRequest = request;
        try {
            const response = await fetchPlugins();
            if (tracking.lastLoadRequest !== request) {
                return;
            }
            if (response.revision && response.revision !== request.revision) {
                request = {
                    ...request,
                    revision: response.revision,
                };
                tracking.lastLoadRequest = request;
            }
            await applyResponse(response);
        } catch {
            if (tracking.lastLoadRequest !== request) {
                return;
            }
            tracking.lastLoadRequest = undefined;
            /** Stops loading while the server can't answer, retrying on the next poll. */
            if (!observable.value.response) {
                await applyResponse(undefined);
            }
        } finally {
            if (tracking.lastLoadRequest === request) {
                tracking.lastLoadRequest = {
                    ...request,
                    isPending: false,
                };
            }
        }
    }

    void load(undefined);
    const removeListener = services.folderData.listen(true, ({live}) => {
        const revision = live?.listing.pluginsRevision;
        if (revision && revision !== tracking.lastLoadRequest?.revision) {
            void load(revision);
        }
    });

    return Object.assign(observable, {
        requestPlugins,
        /** Loads the plugins adding the activities and panes `contributionIds` name. */
        requestContributions(contributionIds: ReadonlyArray<string>) {
            const previousIds = tracking.lastRequestedContributionIds;
            if (
                !contributionIds.length ||
                !tracking.response ||
                (previousIds && contributionIds.every((id) => previousIds.has(id)))
            ) {
                return;
            }
            const requestedIds = new Set(contributionIds);
            function isRequested({id}: Readonly<{id: string}>) {
                return requestedIds.has(id);
            }

            const pluginIds = filterMap(
                tracking.response.plugins,
                ({id, manifest}) => {
                    return manifest?.activities.some(isRequested) ||
                        manifest?.panes.some(isRequested)
                        ? id
                        : undefined;
                },
                check.isDefined,
            );
            tracking.lastRequestedContributionIds = requestedIds;
            requestPlugins(pluginIds);
        },
        /** Loads every active plugin, now and as more turn active. */
        requestAll() {
            if (!tracking.isAllRequested) {
                tracking.isAllRequested = true;
                applyRequests();
            }
        },
        /**
         * Stores the user's choice for a plugin and applies the server's answer. A nullish
         * `decision` forgets the plugin's stored choice.
         */
        async saveDecision(
            requestData: Readonly<{
                pluginId: string;
                decision: PluginDecision | undefined;
                contentHash: string;
            }>,
        ) {
            const response = await fetchApi(pluginDecisionEndpoint, HttpMethod.Put, {
                requestData: {
                    ...requestData,
                    decision: requestData.decision || null,
                },
            });
            if (tracking.lastLoadRequest?.isPending) {
                tracking.lastLoadRequest = undefined;
            }
            await applyResponse(response);
        },
        destroy() {
            tracking.applyCount = undefined;
            tracking.lastLoadRequest = undefined;
            removeListener();
            tracking.stateListenerRemovers.forEach((remove) => remove());
            getObjectTypedValues(tracking.stops).forEach((stops) => {
                stops.forEach((stop) => stop());
            });
            destroyObservable();
        },
    });
}
