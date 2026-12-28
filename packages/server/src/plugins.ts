import {
    PluginDecision,
    pluginManifestFileName,
    pluginManifestShape,
    PluginStatus,
    type PluginDecisionRecord,
    type PluginEntry,
} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {
    awaitedFilter,
    extractErrorMessage,
    filterMap,
    getOrSetFromMap,
    log,
    type SelectFrom,
} from '@augment-vir/common';
import {builtInPlugins} from 'agent-storm';
import {tryGit} from 'agent-storm-util';
import {createHash} from 'node:crypto';
import {watch, type Dirent, type FSWatcher} from 'node:fs';
import {lstat, mkdir, readdir, readFile, realpath} from 'node:fs/promises';
import {dirname, isAbsolute, join, relative} from 'node:path';
import {parseJsonWithShape} from 'object-shape-tester';
import {loadAppStateSnapshot, updateAppState} from './app-state.js';
import {readRunningCoreVersion} from './core-version.js';
import {findBuiltInPluginDir, pluginsDir} from './file-paths.js';
import {pluginIdRenames} from './migrate-plugin-ids.js';
import {isCoreVersionInRange, isValidCoreVersionRange} from './plugin-compat.js';

/** One plugin folder as read from disk. */
type PluginFolder = Readonly<{
    plugin: Readonly<Omit<PluginEntry, 'status'>>;
    /** The browser entry's text, exactly as `contentHash` hashed it. */
    code: string | undefined;
    server:
        | Readonly<{
              /**
               * Hashes only what the server part runs, so rebuilding the browser bundle doesn't
               * restart it and end its in-flight work.
               */
              serverHash: string;
              serverPath: string;
          }>
        | undefined;
    /** The folders holding the manifest and the entries, which changes are watched in. */
    watchedDirs: ReadonlyArray<string>;
}>;

/** Reads the entry at `entry`, relative to `folder` and inside it. */
async function readEntry({entry, folder}: Readonly<{entry: string; folder: string}>) {
    const path = join(folder, entry);
    await assertInsideFolder({
        path,
        folder,
    });
    return {
        path,
        code: await readFile(path, 'utf8'),
    };
}

/** Throws when `path` isn't inside `folder`, following symlinks. */
async function assertInsideFolder({path, folder}: Readonly<{path: string; folder: string}>) {
    const pathFromFolder = relative(folder, await realpath(path));
    if (!pathFromFolder || pathFromFolder.startsWith('..') || isAbsolute(pathFromFolder)) {
        throw new Error(`${path} is outside the plugin's folder.`);
    }
}

async function readPluginFolder({
    folderPath,
    isBuiltIn,
    includeGitRemote,
    name,
}: Readonly<{
    folderPath: string;
    isBuiltIn: boolean;
    includeGitRemote: boolean;
    /** The plugin's id until its manifest is read, and its folder name. */
    name: string;
}>): Promise<PluginFolder> {
    const isSymlink = !!(await lstat(folderPath).catch(() => undefined))?.isSymbolicLink();
    const realPath = await realpath(folderPath).catch(() => folderPath);
    const [
        gitRemote,
        {manifest, contentHash, problem, ...contents},
    ] = await Promise.all([
        includeGitRemote
            ? tryGit(realPath, [
                  'remote',
                  'get-url',
                  'origin',
              ])
            : undefined,
        readPluginFolderContents({
            realPath,
            includeServerHash: true,
        }),
    ]);
    return {
        plugin: {
            id: manifest?.id || name,
            isBuiltIn,
            folderName: name,
            realPath,
            isSymlink,
            gitRemote: gitRemote?.trim() || '',
            contentHash,
            manifest,
            problem,
        },
        ...contents,
    };
}

async function readPluginFolderContents({
    realPath,
    includeServerHash,
}: Readonly<{
    realPath: string;
    includeServerHash?: boolean | undefined;
}>) {
    try {
        const manifestPath = join(realPath, pluginManifestFileName);
        const manifestText = await readFile(manifestPath, 'utf8').catch((error: unknown) => {
            throw new Error(`Its ${pluginManifestFileName} can't be read.`, {
                cause: error,
            });
        });
        const manifest = parseJsonWithShape(manifestText, pluginManifestShape);
        /** The id names the plugin's own data and temp folders, so it must stay one plain segment. */
        if (!/^[a-z\d][\w.-]*$/i.test(manifest.id)) {
            throw new Error(
                `Its ${pluginManifestFileName} id '${manifest.id}' must start with a letter or digit and hold only letters, digits, '.', '_', and '-'.`,
            );
        } else if (pluginIdRenames.some(({legacyId}) => legacyId === manifest.id)) {
            /** Every start moves what's saved under a legacy id to the plugin that had it. */
            throw new Error(
                `Its ${pluginManifestFileName} id '${manifest.id}' is reserved: a built-in plugin used it before.`,
            );
        } else if (!isValidCoreVersionRange(manifest.coreVersionRange)) {
            throw new Error(
                `Its coreVersionRange '${manifest.coreVersionRange}' isn't a valid semver range.`,
            );
        }
        const browserRead = readEntry({
            entry: manifest.browserEntry,
            folder: realPath,
        });
        const serverRead = manifest.serverEntry
            ? readEntry({
                  entry: manifest.serverEntry,
                  folder: realPath,
              })
            : undefined;
        const [
            browser,
            server,
        ] = await Promise.all([
            browserRead,
            serverRead,
        ]);
        return {
            manifest,
            contentHash: createHash('sha256')
                .update(manifestText)
                .update('\0')
                .update(browser.code)
                .update('\0')
                .update(server?.code || '')
                .digest('hex'),
            problem: '',
            code: browser.code,
            server:
                includeServerHash && server
                    ? {
                          serverHash: createHash('sha256')
                              .update(manifestText)
                              .update('\0')
                              .update(server.code)
                              .digest('hex'),
                          serverPath: server.path,
                      }
                    : undefined,
            watchedDirs: [
                realPath,
                dirname(browser.path),
                ...(server ? [dirname(server.path)] : []),
            ],
        };
    } catch (error) {
        return {
            manifest: null,
            contentHash: '',
            problem: extractErrorMessage(error),
            code: undefined,
            server: undefined,
            watchedDirs: [
                realPath,
            ],
        };
    }
}

function isPluginFolderEntry(
    entry: Readonly<SelectFrom<Dirent, {isDirectory: true; isSymbolicLink: true}>>,
) {
    /** A broken symlink still lists, so its problem shows. */
    return entry.isDirectory() || entry.isSymbolicLink();
}

async function readExternalPluginFolders(includeGitRemote: boolean) {
    const entries = await readdir(pluginsDir, {
        withFileTypes: true,
    }).catch(async () => {
        await mkdir(pluginsDir, {
            recursive: true,
        });
        return undefined;
    });
    const directoryNames = (
        entries
            ? entries
                  .filter((entry) => !entry.name.startsWith('.') && isPluginFolderEntry(entry))
                  .map(({name}) => name)
            : await awaitedFilter(
                  (await readdir(pluginsDir)).filter((name) => !name.startsWith('.')),
                  async (name) => isPluginFolderEntry(await lstat(join(pluginsDir, name))),
              )
    ).toSorted();
    return await Promise.all(
        directoryNames.map((name) => {
            return readPluginFolder({
                folderPath: join(pluginsDir, name),
                isBuiltIn: false,
                includeGitRemote,
                name,
            });
        }),
    );
}

/**
 * Every plugin folder: the built-in ones in order, then the plugins folder's by name. A later
 * folder with an id an earlier one has is invalid.
 */
async function readPluginFolders(includeGitRemote: boolean) {
    const [
        builtInFolders,
        externalFolders,
    ] = await Promise.all([
        Promise.all(
            builtInPlugins.map((builtIn) => {
                return readPluginFolder({
                    folderPath: findBuiltInPluginDir(builtIn.id),
                    isBuiltIn: true,
                    includeGitRemote,
                    name: builtIn.id,
                });
            }),
        ),
        readExternalPluginFolders(includeGitRemote),
    ]);
    const foldersById = new Map<PluginEntry['id'], PluginFolder>();
    const folders = [
        ...builtInFolders,
        ...externalFolders,
    ].map((folder): PluginFolder => {
        const firstFolder = foldersById.get(folder.plugin.id);
        if (!firstFolder) {
            foldersById.set(folder.plugin.id, folder);
            return folder;
        }
        return {
            ...folder,
            plugin: {
                ...folder.plugin,
                problem: `The plugin in ${firstFolder.plugin.folderName} already has the id '${folder.plugin.id}'.`,
            },
            code: undefined,
            server: undefined,
        };
    });
    return {
        folders,
        foldersById,
    };
}

/** A plugin's status before its dependencies are checked. */
function findOwnPluginStatus({
    plugin,
    decision,
    coreVersion,
}: Readonly<{
    plugin: Readonly<Omit<PluginEntry, 'status'>>;
    decision: Readonly<PluginDecisionRecord> | undefined;
    coreVersion: string;
}>) {
    if (plugin.problem) {
        return PluginStatus.Invalid;
    } else if (
        plugin.manifest &&
        !isCoreVersionInRange({
            coreVersion,
            coreVersionRange: plugin.manifest.coreVersionRange,
        })
    ) {
        return PluginStatus.IncompatibleCore;
    } else if (plugin.isBuiltIn) {
        return decision?.decision === PluginDecision.Blocked
            ? PluginStatus.Blocked
            : decision ||
                builtInPlugins.find((builtIn) => builtIn.id === plugin.id)?.isEnabledByDefault
              ? PluginStatus.Active
              : PluginStatus.Disabled;
    } else if (!decision) {
        return PluginStatus.NeedsApproval;
    }
    const statusByDecision: Readonly<Record<PluginDecision, PluginStatus>> = {
        [PluginDecision.Approved]:
            decision.contentHash === plugin.contentHash
                ? PluginStatus.Active
                : PluginStatus.Changed,
        [PluginDecision.TrustedWhileDeveloping]: plugin.isSymlink
            ? PluginStatus.Active
            : PluginStatus.NeedsApproval,
        [PluginDecision.Blocked]: PluginStatus.Blocked,
    };
    return statusByDecision[decision.decision];
}

/**
 * Marks active plugins with unavailable required dependencies, including dependencies that lose
 * their own required plugins.
 */
function applyDependencies(plugins: ReadonlyArray<Readonly<PluginEntry>>) {
    const activePlugins: Readonly<PluginEntry>[] = [];
    const activeIds = new Set<PluginEntry['id']>();
    plugins.forEach((plugin) => {
        if (plugin.status === PluginStatus.Active) {
            activePlugins.push(plugin);
            activeIds.add(plugin.id);
        }
    });
    const pluginsMissingDependencies = new Set<Readonly<PluginEntry>>();
    activePlugins.forEach((plugin) => {
        if (plugin.manifest?.dependencies?.some((dependencyId) => !activeIds.has(dependencyId))) {
            pluginsMissingDependencies.add(plugin);
        }
    });
    if (!pluginsMissingDependencies.size) {
        return plugins.slice();
    }

    const activePluginsById = Map.groupBy(activePlugins, (plugin) => plugin.id);
    const dependentsById = new Map<PluginEntry['id'], Set<Readonly<PluginEntry>>>();
    activePlugins.forEach((plugin) => {
        (plugin.manifest?.dependencies || []).forEach((dependencyId) => {
            getOrSetFromMap(dependentsById, dependencyId, () => new Set()).add(plugin);
        });
    });
    /** The Set iterator also visits plugins added during the loop. */
    for (const plugin of pluginsMissingDependencies) {
        if (
            activePluginsById
                .get(plugin.id)
                ?.every((entry) => pluginsMissingDependencies.has(entry))
        ) {
            activePluginsById.delete(plugin.id);
            dependentsById.get(plugin.id)?.forEach((dependent) => {
                pluginsMissingDependencies.add(dependent);
            });
        }
    }

    return plugins.map((plugin) => {
        return pluginsMissingDependencies.has(plugin)
            ? {
                  ...plugin,
                  status: PluginStatus.MissingDependency,
              }
            : plugin;
    });
}

const decisionIndexesByList = new WeakMap<
    ReadonlyArray<Readonly<PluginDecisionRecord>>,
    ReadonlyMap<PluginDecisionRecord['pluginId'], Readonly<PluginDecisionRecord>>
>();

async function readPluginsNow({
    includeGitRemote = false,
}: Readonly<{includeGitRemote?: boolean | undefined}> = {}) {
    const [
        {folders, foldersById},
        {pluginDecisions},
        coreVersion,
    ] = await Promise.all([
        readPluginFolders(includeGitRemote),
        loadAppStateSnapshot(),
        readRunningCoreVersion(),
    ]);
    const decisionsByPluginId = pluginDecisions?.length
        ? getOrSetFromMap(decisionIndexesByList, pluginDecisions, () => {
              const byId = new Map<
                  PluginDecisionRecord['pluginId'],
                  Readonly<PluginDecisionRecord>
              >();
              pluginDecisions.forEach((decision) => {
                  getOrSetFromMap(byId, decision.pluginId, () => decision);
              });
              return byId;
          })
        : undefined;
    const plugins = applyDependencies(
        folders.map((folder) => {
            return {
                ...folder.plugin,
                status: findOwnPluginStatus({
                    plugin: folder.plugin,
                    decision: decisionsByPluginId?.get(folder.plugin.id),
                    coreVersion,
                }),
            };
        }),
    );
    const pluginsById = new Map<PluginEntry['id'], PluginEntry>();
    plugins.forEach((plugin) => {
        getOrSetFromMap(pluginsById, plugin.id, () => plugin);
    });
    return {
        folders,
        foldersById,
        pluginsById,
        response: {
            pluginsDir,
            coreVersion,
            plugins,
            decisions:
                pluginDecisions?.map((decision) => {
                    return {
                        ...decision,
                    };
                }) || [],
        },
    };
}

type PluginsRead = Awaited<ReturnType<typeof readPluginsNow>>;
type VersionedPluginsResponse = PluginsRead['response'] & {revision: string};

const pluginsCache: {
    /** Dropped whenever a watched folder or a decision changes. */
    read:
        | {
              result: Promise<Omit<PluginsRead, 'response'> & {response: VersionedPluginsResponse}>;
              response: Promise<VersionedPluginsResponse> | undefined;
              revision: Promise<string> | undefined;
          }
        | undefined;
    watchers: Map<string, FSWatcher>;
} = {
    read: undefined,
    watchers: new Map(),
};

function forgetPlugins() {
    pluginsCache.read = undefined;
}

function createWatcher(dir: string) {
    try {
        return watch(
            dir,
            {
                persistent: false,
            },
            forgetPlugins,
        ).on('error', forgetPlugins);
    } catch (error) {
        log.warning(`Can't watch ${dir} for plugin changes: ${extractErrorMessage(error)}`);
        return undefined;
    }
}

/** Watches exactly the folders `read` depends on, closing watchers on folders it no longer does. */
function syncWatchers({folders}: Readonly<PluginsRead>) {
    const dirs = new Set([
        pluginsDir,
    ]);
    folders.forEach(({watchedDirs}) => {
        watchedDirs.forEach((dir) => {
            dirs.add(dir);
        });
    });
    /** `dirs.delete` also drains `dirs`, leaving only the directories that still need a watcher. */
    pluginsCache.watchers.forEach((watcher, dir) => {
        if (!dirs.delete(dir)) {
            watcher.close();
            pluginsCache.watchers.delete(dir);
        }
    });
    dirs.forEach((dir) => {
        const watcher = createWatcher(dir);
        if (watcher) {
            pluginsCache.watchers.set(dir, watcher);
        }
    });
}

const pluginChanges: {
    listeners: ReadonlyArray<() => void>;
    /** The revision the listeners last heard about. */
    revision: string | undefined;
} = {
    listeners: [],
    revision: undefined,
};

/**
 * Calls `listener` whenever a read of the plugins answers differently than the last. Reads happen
 * whenever a window polls, or a decision is saved, after a plugin's files changed.
 */
export function listenToPluginChanges(listener: () => void) {
    pluginChanges.listeners = [
        ...pluginChanges.listeners,
        listener,
    ];
}

function readPluginsCached() {
    if (!pluginsCache.read) {
        const reading = readPluginsNow({
            includeGitRemote: true,
        }).then((read) => {
            const revision = createHash('sha256')
                .update(JSON.stringify(read.response))
                .digest('hex');
            if (pluginsCache.read?.result === reading) {
                syncWatchers(read);
                if (revision !== pluginChanges.revision) {
                    pluginChanges.revision = revision;
                    pluginChanges.listeners.forEach((listener) => listener());
                }
            }
            return {
                ...read,
                response: {
                    ...read.response,
                    revision,
                },
            };
        });
        pluginsCache.read = {
            result: reading,
            response: undefined,
            revision: undefined,
        };
        reading.catch(() => {
            if (pluginsCache.read?.result === reading) {
                forgetPlugins();
            }
        });
    }
    return pluginsCache.read;
}

/** Every plugin and every stored decision. */
export function readPlugins() {
    const read = readPluginsCached();
    read.response ||= read.result.then(({response}) => response);
    return read.response;
}

/** Changes whenever {@link readPlugins} would answer differently. */
export function readPluginsRevision() {
    const read = readPluginsCached();
    read.revision ||= read.result.then(({response}) => response.revision);
    return read.revision;
}

/**
 * The browser entry of the active plugin with id `pluginId`. Read fresh, and hashed and served from
 * the same read, so a file changed since approval can't be served under the old approval.
 */
export async function readActivePluginCode(pluginId: string) {
    /**
     * A page load asks for every plugin's code at once, so re-reading every plugin folder (each
     * with a `git` spawn) per request multiplies. Only this plugin's folder is read fresh when its
     * hash still matches the cached status. Any mismatch falls through to a full fresh read.
     */
    const cached = await readPluginsCached().result;
    const cachedFolder = cached.foldersById.get(pluginId);
    const cachedPlugin = cached.pluginsById.get(pluginId);
    const cachedPath = cachedFolder?.plugin.realPath;
    const freshContents =
        cachedPath && cachedPlugin?.status === PluginStatus.Active
            ? await readPluginFolderContents({
                  realPath: await realpath(cachedPath).catch(() => cachedPath),
              })
            : undefined;
    if (freshContents?.code && freshContents.contentHash === cachedPlugin?.contentHash) {
        return {
            code: freshContents.code,
            contentHash: freshContents.contentHash,
        };
    }
    const {foldersById, pluginsById} = await readPluginsNow();
    const folder = foldersById.get(pluginId);
    const plugin = pluginsById.get(pluginId);
    if (!folder?.code || plugin?.status !== PluginStatus.Active) {
        throw new Error(`Plugin '${pluginId}' isn't approved to run.`);
    }
    return {
        code: folder.code,
        contentHash: folder.plugin.contentHash,
    };
}

/**
 * Every active plugin with a server part, read fresh so each `serverHash` matches the files at
 * `serverPath` as they are now.
 */
export async function readActivePluginServers() {
    const {folders, pluginsById} = await readPluginsNow();
    return filterMap(
        folders,
        ({server, plugin: {id}}) => {
            if (!server) {
                return undefined;
            }
            const plugin = pluginsById.get(id);
            if (plugin?.status !== PluginStatus.Active) {
                return undefined;
            }
            return {
                pluginId: plugin.id,
                manifest: plugin.manifest,
                ...server,
                dependencies: plugin.manifest?.dependencies || [],
                optionalDependencies: plugin.manifest?.optionalDependencies || [],
            };
        },
        check.isDefined,
    );
}

/**
 * Stores `decision` for the plugin with id `pluginId`. Approving an external plugin approves the
 * version whose hash is `contentHash`, and fails once the plugin's files differ from it. Approving
 * a built-in plugin turns it on whatever its files hold.
 */
export async function savePluginDecision({
    pluginId,
    decision,
    contentHash,
}: Readonly<{
    pluginId: string;
    /** Nullish forgets the plugin's decision. */
    decision?: PluginDecision | null | undefined;
    contentHash: string;
}>) {
    if (
        decision === PluginDecision.Approved ||
        decision === PluginDecision.TrustedWhileDeveloping
    ) {
        const {foldersById} = await readPluginsNow();
        const plugin = foldersById.get(pluginId)?.plugin;
        if (!plugin || plugin.problem) {
            throw new Error(`There's no valid plugin with id '${pluginId}' to approve.`);
        } else if (plugin.isBuiltIn) {
            if (decision === PluginDecision.TrustedWhileDeveloping) {
                throw new Error('A built-in plugin is turned on by approving it.');
            }
        } else if (decision === PluginDecision.Approved && plugin.contentHash !== contentHash) {
            throw new Error(`Plugin '${pluginId}' changed since it was shown. Review it again.`);
        } else if (decision === PluginDecision.TrustedWhileDeveloping && !plugin.isSymlink) {
            throw new Error('Only a symlinked plugin can be trusted while you develop it.');
        }
    }
    await updateAppState((state) => {
        return {
            ...state,
            pluginDecisions: [
                ...(state.pluginDecisions || []).filter((entry) => entry.pluginId !== pluginId),
                ...(decision
                    ? [
                          {
                              pluginId,
                              decision,
                              contentHash: decision === PluginDecision.Approved ? contentHash : '',
                          },
                      ]
                    : []),
            ],
        };
    });
    forgetPlugins();
    return await readPlugins();
}
