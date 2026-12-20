import {
    FolderSettingsApproval,
    FolderSettingsDecision,
    type decidedFolderSettingsShape,
    type FolderInfo,
} from '@agent-storm/common';
import {
    agentStormConfigBaseName,
    agentStormConfigShape,
    type AgentStormConfig,
} from '@agent-storm/config';
import {assertWrap, check} from '@augment-vir/assert';
import {
    extractErrorMessage,
    filterMap,
    getOrSetFromMap,
    log,
    omitObjectKeys,
    type MaybePromise,
    type ReadonlyDeep,
    type SelectFrom,
} from '@augment-vir/common';
import {currentOperatingSystem, OperatingSystem} from '@augment-vir/node';
import {
    findFolderTrust,
    isReviewFolder,
    normalizePath,
    readTrustedFolders,
    runCommand,
    tryGit,
} from 'agent-storm-util';
import {
    configFileParsers,
    ConfigFileType,
    deduceFileType,
    findConfigFile,
    MultipleConfigFilesError,
    type FindConfigFilesUpwardParams,
} from 'config-vir';
import {type AnyDuration} from 'date-vir';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, extname, isAbsolute, join, resolve} from 'node:path';
import {Worker} from 'node:worker_threads';
import {assertValidShape, assertWrapValidShape} from 'object-shape-tester';
import {loadAppStateSnapshot, updateAppState} from './app-state.js';

type DecidedFolderSettings = ReadonlyDeep<typeof decidedFolderSettingsShape.runtimeType>;

type FolderSettingsDecisions = Readonly<{
    approvals: ReadonlyArray<DecidedFolderSettings>;
    denials: ReadonlyArray<DecidedFolderSettings>;
}>;

/** One folder settings file and what became of it. */
type FolderSettingsFile = {
    path: string;
    /** The file's text. Empty when it can't be read. */
    text: string;
    contentHash: string;
    approval: FolderSettingsApproval;
    /** Undefined when the file is skipped or invalid, which `problem` explains. */
    folderSettings: AgentStormConfig | undefined;
    /** Also set when the file is read but some of its fields are held back. */
    problem: string;
};

/**
 * TS and JS settings files run code when they're read, and a folder's files come from whoever wrote
 * the repo, including the author of a PR being reviewed. They're skipped until the user approves
 * them, and a repo's later versions of the file are trusted from then on.
 */
const executableFileTypes: ReadonlyArray<ConfigFileType> = [
    ConfigFileType.Ts,
    ConfigFileType.Js,
];

function hashText(text: string) {
    return createHash('sha256').update(text).digest('hex');
}

/** Settings file reads still running, shared so concurrent callers read each file once. */
const folderSettingsTextReads = new Map<
    string,
    Promise<SelectFrom<FolderSettingsFile, {text: true; contentHash: true}>>
>();

function readFolderSettingsText(path: string) {
    const pending = folderSettingsTextReads.get(path);
    if (pending) {
        return pending;
    }
    const read = readFile(path, 'utf8').then(finishRead, () => finishRead(''));
    folderSettingsTextReads.set(path, read);
    return read;

    function finishRead(text: string) {
        if (folderSettingsTextReads.get(path) === read) {
            folderSettingsTextReads.delete(path);
        }
        return {
            text,
            contentHash: text ? hashText(text) : '',
        };
    }
}

/**
 * Each TS or JS settings file is run once per text, so a change to a file it imports isn't seen
 * until its own text changes. A failed run is cached too, so it sticks until the file's text
 * changes.
 */
const executableSettingsCache = new Map<
    string,
    {
        contentHash: string;
        parsed: Promise<unknown>;
    }
>();

function parseExecutableSettingsFile({
    path,
    contentHash,
}: Readonly<{
    path: string;
    contentHash: string;
}>) {
    const cached = executableSettingsCache.get(path);
    if (cached?.contentHash === contentHash) {
        return cached.parsed;
    }
    const parsed = runSettingsFileInWorker(path);
    executableSettingsCache.set(path, {
        contentHash,
        parsed,
    });
    return parsed;
}

/**
 * Runs a TS or JS settings file in a worker thread rather than the server's own. `tsx watch`
 * restarts the dev server whenever a file the server imported changes, and a settings file imports
 * files from its repo, so running one in the server restarted it on every edit in a watched repo.
 */
function runSettingsFileInWorker(path: string) {
    return new Promise<unknown>((resolvePromise, reject) => {
        const worker = new Worker(resolve(import.meta.dirname, 'settings-file-worker.js'), {
            workerData: path,
        });
        worker.once('message', async (parsed: unknown) => {
            resolvePromise(parsed);
            await worker.terminate();
        });
        worker.once('error', reject);
        worker.once('exit', (exitCode) => {
            reject(
                new Error(`The settings file worker exited with code ${exitCode} before posting.`),
            );
        });
    });
}

const pendingFolderRemoteUrls = new Map<string, Promise<string>>();

/**
 * The `origin` URL of the repo holding `folder`, without its protocol, user, port, or `.git`, so
 * the SSH and HTTPS forms of one repo match. Empty when there's no `origin`.
 */
function readRemoteUrl(folder: string) {
    const pending = pendingFolderRemoteUrls.get(folder);
    if (pending) {
        return pending;
    }
    const read = tryGit(folder, [
        'remote',
        'get-url',
        'origin',
    ])
        .then((remote) => {
            return (
                remote
                    ?.trim()
                    .replace(/^[a-z][a-z\d+.-]*:\/\//i, '')
                    .replace(/^[^@/]+@/, '')
                    .replace(/^([^/:]+):(?:\d+\/)?/, '$1/')
                    .replace(/\/$/, '')
                    .replace(/\.git$/, '')
                    .toLowerCase() || ''
            );
        })
        .finally(() => {
            pendingFolderRemoteUrls.delete(folder);
        });
    pendingFolderRemoteUrls.set(folder, read);
    return read;
}

/** Whether `decision` was made on a copy of the repo `path` is in. */
function isSameRepo({
    decision,
    path,
    remoteUrl,
}: Readonly<{
    decision: DecidedFolderSettings;
    path: string;
    remoteUrl: string;
}>) {
    return decision.remoteUrl ? decision.remoteUrl === remoteUrl : decision.path === path;
}

async function readFolderSettingsFile({
    path,
    approvals,
    denials,
}: Readonly<{
    path: string;
}> &
    FolderSettingsDecisions): Promise<FolderSettingsFile> {
    const fileType = deduceFileType(path);
    const isExecutable = !fileType || executableFileTypes.includes(fileType);
    async function readApprovalRemoteUrl() {
        const needsRemoteUrl =
            approvals.some(({remoteUrl}) => remoteUrl) || denials.some(({remoteUrl}) => remoteUrl);
        return needsRemoteUrl ? await readRemoteUrl(dirname(dirname(path))) : '';
    }
    const executableRemoteUrl = isExecutable ? await readApprovalRemoteUrl() : undefined;
    const {text, contentHash} = await readFolderSettingsText(path);
    function findApproval(remoteUrl: string) {
        function matchesRepo(decision: DecidedFolderSettings) {
            return isSameRepo({
                decision,
                path,
                remoteUrl,
            });
        }
        /**
         * Every clone and worktree of a repo has its own copy of its settings file, so a decision
         * on its text covers all of them. It doesn't cover the same text in another repo, where a
         * TS settings file's imports are other files. Approving any text of a repo's file trusts
         * its later versions too, short of one the user denied, so a changed TS or JS settings
         * file, or a changed `postWorktreeCmd` or `review.initCmd`, runs without asking again. PR
         * review copies never get here.
         */
        if (
            contentHash &&
            approvals.some((decision) => {
                return decision.contentHash === contentHash && matchesRepo(decision);
            })
        ) {
            return FolderSettingsApproval.Approved;
        } else if (
            contentHash &&
            denials.some((decision) => {
                return decision.contentHash === contentHash && matchesRepo(decision);
            })
        ) {
            return FolderSettingsApproval.Denied;
        } else {
            return approvals.some(matchesRepo)
                ? FolderSettingsApproval.Approved
                : FolderSettingsApproval.NeedsApproval;
        }
    }
    const executableApproval =
        executableRemoteUrl == undefined ? undefined : findApproval(executableRemoteUrl);
    const base = {
        path,
        text,
        contentHash,
    };
    if (executableApproval && executableApproval !== FolderSettingsApproval.Approved) {
        return {
            ...base,
            approval: executableApproval,
            folderSettings: undefined,
            problem:
                executableApproval === FolderSettingsApproval.Denied
                    ? 'Not read, since you denied it.'
                    : "Not read until you approve it, since TS and JS settings files run code when they're read.",
        };
    }
    try {
        const parsed: unknown = isExecutable
            ? await parseExecutableSettingsFile({
                  path,
                  contentHash,
              })
            : assertWrap
                  .hasKey(configFileParsers[assertWrap.isDefined(fileType)], 'parseRawContents')
                  .parseRawContents({
                      rawContents: text,
                  });
        assertValidShape(parsed, agentStormConfigShape, {}, 'Invalid Agent Storm config.');
        /** These fields run commands, so they're held back until the user approves the file. */
        const postWorktreeCommandField = parsed.postWorktreeCmd ? 'postWorktreeCmd' : '';
        const reviewCommandField = parsed.review?.initCmd ? 'review.initCmd' : '';
        const approval =
            executableApproval ||
            (postWorktreeCommandField || reviewCommandField
                ? findApproval(await readApprovalRemoteUrl())
                : FolderSettingsApproval.NotNeeded);
        const isHeldBack =
            approval !== FolderSettingsApproval.NotNeeded &&
            approval !== FolderSettingsApproval.Approved;
        const commandFields = isHeldBack
            ? [
                  postWorktreeCommandField,
                  reviewCommandField,
              ]
                  .filter(check.isTruthy)
                  .join(', ')
            : '';
        return {
            ...base,
            approval,
            folderSettings: isHeldBack
                ? omitObjectKeys(parsed, [
                      'postWorktreeCmd',
                      'review',
                  ])
                : parsed,
            problem: isHeldBack
                ? approval === FolderSettingsApproval.Denied
                    ? `Ignored, since you denied this file: ${commandFields}.`
                    : `Ignored until you approve this file, since they run commands: ${commandFields}.`
                : '',
        };
    } catch (error) {
        return {
            ...base,
            approval: executableApproval || FolderSettingsApproval.NotNeeded,
            folderSettings: undefined,
            problem: extractErrorMessage(error),
        };
    }
}

/** Every folder settings file the user approved or denied, as its text was then. */
async function loadFolderSettingsDecisions() {
    const state = await loadAppStateSnapshot();
    return {
        approvals: state.approvedFolderSettings || [],
        denials: state.deniedFolderSettings || [],
    };
}

/**
 * A PR's review copy holds whatever the PR's author wrote, so its own settings files are never
 * read. It gets the settings of the version the user last approved for its repo instead, or none.
 */
async function readReviewFolderSettings({
    folder,
    approvals,
}: Readonly<{
    folder: string;
    approvals: ReadonlyArray<DecidedFolderSettings>;
}>): Promise<FolderSettingsFile[]> {
    const remoteUrl = await readRemoteUrl(folder);
    const lastApproval = remoteUrl
        ? approvals.findLast((approval) => {
              return !!approval.folderSettings && approval.remoteUrl === remoteUrl;
          })
        : undefined;
    return lastApproval?.folderSettings
        ? [
              {
                  path: lastApproval.path,
                  text: '',
                  contentHash: lastApproval.contentHash,
                  approval: FolderSettingsApproval.Approved,
                  folderSettings: assertWrapValidShape(
                      structuredClone(lastApproval.folderSettings),
                      agentStormConfigShape,
                  ),
                  problem: '',
              },
          ]
        : [];
}

type FolderSettingsPathReads = Map<string, Promise<string[]>>;

function findFolderSettingsPaths(
    {startDirectory, stopDirectory, baseName}: Readonly<FindConfigFilesUpwardParams>,
    pathsByDirectory?: FolderSettingsPathReads | undefined,
) {
    const boundary = resolve(stopDirectory);

    /** Recursive, so its return type can't be inferred. */
    function findPaths(directory: string): Promise<string[]> {
        if (directory === boundary) {
            return Promise.resolve([]);
        }
        const cached = pathsByDirectory?.get(directory);
        if (cached) {
            return cached;
        }
        const parent = dirname(directory);
        const localPathRead = findConfigFile({
            directory,
            baseName,
        });
        const inheritedPathsRead = directory === parent ? [] : findPaths(parent);
        const paths = Promise.all([
            localPathRead,
            inheritedPathsRead,
        ]).then(
            ([
                localPath,
                inheritedPaths,
            ]) => {
                return localPath
                    ? [
                          localPath,
                          ...inheritedPaths,
                      ]
                    : inheritedPaths;
            },
        );
        pathsByDirectory?.set(directory, paths);
        return paths;
    }

    return findPaths(resolve(startDirectory));
}

/**
 * Every `.agent-storm/agent-storm.config.*` file from `folder` up to the home folder, nearest
 * first. The home folder's own is skipped: `~/.agent-storm` is Agent Storm's data folder, not a
 * folder's. A PR's review copy gets its repo's last approved settings instead of its own files.
 */
export async function readFolderSettingsFiles({
    folder,
    decisions,
    findPaths = findFolderSettingsPaths,
    readDecisions = loadFolderSettingsDecisions,
    readTrustedPaths = readTrustedFolders,
}: Readonly<{
    folder: string;
    decisions?: FolderSettingsDecisions | undefined;
    findPaths?: typeof findFolderSettingsPaths | undefined;
    readDecisions?: typeof loadFolderSettingsDecisions | undefined;
    readTrustedPaths?: typeof readTrustedFolders | undefined;
}>): Promise<FolderSettingsFile[]> {
    if (
        !(await findFolderTrust({
            folder,
            trustedFolders: await readTrustedPaths(),
        }))
    ) {
        return [];
    } else if (isReviewFolder(folder)) {
        return await readReviewFolderSettings({
            folder,
            approvals: (decisions || (await readDecisions())).approvals,
        });
    }
    const home = homedir();
    function describeProblem(error: unknown) {
        return {
            path: error instanceof MultipleConfigFilesError ? error.configPaths.join(', ') : folder,
            text: '',
            contentHash: '',
            approval: FolderSettingsApproval.NotNeeded,
            folderSettings: undefined,
            problem: `None of this folder's settings files apply: ${extractErrorMessage(error)}`,
        } satisfies FolderSettingsFile;
    }
    const settingsPaths = await findPaths({
        startDirectory: folder,
        stopDirectory: home,
        baseName: agentStormConfigBaseName,
    }).catch(describeProblem);
    if (!check.isArray(settingsPaths)) {
        return [
            settingsPaths,
        ];
    } else if (!settingsPaths.length) {
        return [];
    }
    const settingsDecisions = decisions || (await readDecisions());
    return await Promise.all(
        settingsPaths.map((path) => {
            return readFolderSettingsFile({
                path,
                ...settingsDecisions,
            });
        }),
    ).catch((error: unknown) => {
        return [
            describeProblem(error),
        ];
    });
}

/**
 * How long a folder's settings files are trusted before they're read again. The folder sweep asks
 * for every folder on each pass, so this keeps an idle app from rereading them constantly.
 */
const folderSettingsCacheDuration = {
    milliseconds: 30_000,
} as const satisfies AnyDuration;

type FolderSettingsSnapshot = Readonly<{
    settings: ReadonlyArray<AgentStormConfig>;
    hasUnapprovedSettings: boolean;
}>;

type FolderSettingsCacheEntry = Readonly<{
    expiresAtMs: number;
    snapshot: MaybePromise<FolderSettingsSnapshot>;
}>;

const folderSettingsCache = new Map<string, FolderSettingsCacheEntry>();
const approvalFlagsByPendingSettings = new WeakMap<
    Promise<FolderSettingsSnapshot>,
    Promise<boolean>
>();

function readCachedFolderSettings(entry: FolderSettingsCacheEntry | undefined, now: number) {
    return entry && entry.expiresAtMs > now ? entry.snapshot : undefined;
}

const approvalsByPathByList = new WeakMap<
    FolderSettingsDecisions['approvals'],
    ReadonlyMap<DecidedFolderSettings['path'], ReadonlyArray<DecidedFolderSettings>>
>();

/**
 * Saves the settings of each approved file whose text has none saved yet, so a PR's review copy of
 * its repo can use them.
 */
async function saveApprovedSettings(files: ReadonlyArray<Readonly<FolderSettingsFile>>) {
    const approvedFiles = files.filter(
        (file): file is Readonly<FolderSettingsFile & {folderSettings: AgentStormConfig}> => {
            return (
                file.approval === FolderSettingsApproval.Approved &&
                file.folderSettings != undefined
            );
        },
    );
    if (!approvedFiles.length) {
        return;
    }
    const {approvals} = await loadFolderSettingsDecisions();
    const approvalsByPath = getOrSetFromMap(approvalsByPathByList, approvals, () => {
        return Map.groupBy(approvals, ({path}) => path);
    });
    const entries = (
        await Promise.all(
            approvedFiles
                .filter((file) => {
                    return !approvalsByPath.get(file.path)?.some((approval) => {
                        return (
                            approval.contentHash === file.contentHash && !!approval.folderSettings
                        );
                    });
                })
                .map(async (file) => {
                    const remoteUrl = await readRemoteUrl(dirname(dirname(file.path)));
                    const isSaved = approvals.some((approval) => {
                        return (
                            approval.contentHash === file.contentHash &&
                            !!approval.folderSettings &&
                            isSameRepo({
                                decision: approval,
                                path: file.path,
                                remoteUrl,
                            })
                        );
                    });
                    return isSaved
                        ? undefined
                        : {
                              path: file.path,
                              contentHash: file.contentHash,
                              remoteUrl: remoteUrl || undefined,
                              folderSettings: omitObjectKeys(file.folderSettings, [
                                  'bots',
                              ]),
                          };
                }),
        )
    ).filter(check.isTruthy);
    if (!entries.length) {
        return;
    }
    await updateAppState((state) => {
        return {
            ...state,
            approvedFolderSettings: [
                ...(state.approvedFolderSettings || []).filter((approval) => {
                    return !entries.some((entry) => {
                        return (
                            approval.contentHash === entry.contentHash &&
                            isSameRepo({
                                decision: approval,
                                path: entry.path,
                                remoteUrl: entry.remoteUrl || '',
                            })
                        );
                    });
                }),
                ...entries,
            ],
        };
    });
}

function loadFolderSettingsSnapshot(
    normalizedFolder: string,
    readOptions?: Readonly<
        Omit<Parameters<typeof readFolderSettingsFiles>[0], 'folder' | 'decisions'>
    >,
) {
    const now = Date.now();
    const cached = readCachedFolderSettings(folderSettingsCache.get(normalizedFolder), now);
    if (cached) {
        return cached;
    }
    /** Map insertion order is expiry order because every entry uses the same lifetime. */
    for (const [
        cachedPath,
        entry,
    ] of folderSettingsCache) {
        if (entry.expiresAtMs > now) {
            break;
        }
        folderSettingsCache.delete(cachedPath);
    }
    const expiresAtMs = now + folderSettingsCacheDuration.milliseconds;
    const reading = readFolderSettingsFiles({
        folder: normalizedFolder,
        ...readOptions,
    }).then(async (readFiles) => {
        if (readFiles.length) {
            await saveApprovedSettings(readFiles).catch((error: unknown) => {
                log.warning(
                    `Couldn't save approved folder settings: ${extractErrorMessage(error)}`,
                );
            });
        }
        const snapshot = {
            settings: filterMap(readFiles, ({folderSettings}) => folderSettings, check.isTruthy),
            hasUnapprovedSettings: readFiles.some(({contentHash, approval}) => {
                return !!contentHash && approval === FolderSettingsApproval.NeedsApproval;
            }),
        } satisfies FolderSettingsSnapshot;
        if (folderSettingsCache.get(normalizedFolder)?.snapshot === reading) {
            folderSettingsCache.set(normalizedFolder, {
                expiresAtMs,
                snapshot,
            });
        }
        return snapshot;
    });
    folderSettingsCache.set(normalizedFolder, {
        expiresAtMs,
        snapshot: reading,
    });
    reading.catch(() => {
        if (folderSettingsCache.get(normalizedFolder)?.snapshot === reading) {
            folderSettingsCache.delete(normalizedFolder);
        }
    });
    return reading;
}

/** The settings of each of `folder`'s valid settings files, nearest first. */
export async function loadFolderSettings(folder: string): Promise<AgentStormConfig[]> {
    const read = loadFolderSettingsSnapshot(
        folderSettingsCache.has(folder) ? folder : normalizePath(folder),
    );
    return (check.isPromise(read) ? await read : read).settings.slice();
}

function createFolderSettingsBatchReaders() {
    const reads: {
        pathsByDirectory: FolderSettingsPathReads | undefined;
        decisions: ReturnType<typeof loadFolderSettingsDecisions> | undefined;
        trustedPaths: ReturnType<typeof readTrustedFolders> | undefined;
    } = {
        pathsByDirectory: undefined,
        decisions: undefined,
        trustedPaths: undefined,
    };

    return {
        findPaths(params: Readonly<FindConfigFilesUpwardParams>) {
            reads.pathsByDirectory ||= new Map();
            return findFolderSettingsPaths(params, reads.pathsByDirectory);
        },
        readDecisions() {
            reads.decisions ||= loadFolderSettingsDecisions();
            return reads.decisions;
        },
        readTrustedPaths() {
            reads.trustedPaths ||= readTrustedFolders();
            return reads.trustedPaths;
        },
    };
}

/**
 * Returns approval flags in the same order as the folders. Shares settings searches for common
 * ancestor directories within one poll.
 */
export async function readFoldersWithSettingsApproval<
    Folder extends SelectFrom<FolderInfo, {path: true}>,
>(folders: ReadonlyArray<Readonly<Folder>>) {
    const now = Date.now();
    let readOptions: ReturnType<typeof createFolderSettingsBatchReaders> | undefined;
    let pending: {indexes: number[]; reads: Promise<boolean>[]} | undefined;
    const unapprovedSettingsByIndex = folders.map(({path}, index) => {
        const entry = folderSettingsCache.get(path);
        const cached = readCachedFolderSettings(entry, now);
        if (cached && check.isNotPromise(cached)) {
            return cached.hasUnapprovedSettings;
        }
        const normalizedFolder = entry ? path : normalizePath(path);
        /** Review copies only load approved settings, so their resolved badge is false. */
        if (isReviewFolder(normalizedFolder)) {
            return false;
        }
        if (!cached) {
            /** Created on the first cache miss, so an all-cached poll allocates none. */
            readOptions ||= createFolderSettingsBatchReaders();
        }
        const snapshot = cached || loadFolderSettingsSnapshot(normalizedFolder, readOptions);
        if (!check.isPromise(snapshot)) {
            return snapshot.hasUnapprovedSettings;
        }
        const existingRead = approvalFlagsByPendingSettings.get(snapshot);
        const approvalRead =
            existingRead || snapshot.then(({hasUnapprovedSettings}) => hasUnapprovedSettings);
        if (!existingRead) {
            approvalFlagsByPendingSettings.set(snapshot, approvalRead);
        }
        pending ||= {
            indexes: [],
            reads: [],
        };
        pending.indexes.push(index);
        pending.reads.push(approvalRead);
        return false;
    });
    if (pending) {
        const resolvedFlags = await Promise.all(pending.reads);
        pending.indexes.forEach((folderIndex, pendingIndex) => {
            unapprovedSettingsByIndex[folderIndex] = assertWrap.isDefined(
                resolvedFlags[pendingIndex],
            );
        });
    }
    return {
        folders,
        unapprovedSettingsByIndex,
    };
}

/**
 * Approves or denies the settings file at `path` as its text is now, or forgets every approval of
 * its repo's settings files. Either decision covers this text in every copy of the repo, but
 * approval doesn't cover files a TS or JS settings file imports. An approval also trusts the repo's
 * other versions of the file, short of ones the user denied.
 */
export async function saveFolderSettingsApproval({
    path,
    contentHash,
    decision,
}: Readonly<{
    path: string;
    contentHash: string;
    decision: FolderSettingsDecision;
}>) {
    if (decision === FolderSettingsDecision.Approve) {
        const text = await readFile(path, 'utf8');
        if (hashText(text) !== contentHash) {
            throw new Error(`${path} changed since it was shown. Review it again.`);
        }
    }
    const remoteUrl = await readRemoteUrl(dirname(dirname(path)));
    function isThisRepo(entry: DecidedFolderSettings) {
        return isSameRepo({
            decision: entry,
            path,
            remoteUrl,
        });
    }
    function isThisText(entry: DecidedFolderSettings) {
        return entry.contentHash === contentHash && isThisRepo(entry);
    }
    await updateAppState((state) => {
        const decided = [
            {
                path,
                contentHash,
                remoteUrl: remoteUrl || undefined,
            },
        ];
        return {
            ...state,
            approvedFolderSettings: [
                ...(state.approvedFolderSettings || []).filter((entry) => {
                    return decision === FolderSettingsDecision.Clear
                        ? !isThisRepo(entry)
                        : !isThisText(entry);
                }),
                ...(decision === FolderSettingsDecision.Approve ? decided : []),
            ],
            deniedFolderSettings: [
                ...(state.deniedFolderSettings || []).filter((entry) => !isThisText(entry)),
                ...(decision === FolderSettingsDecision.Deny ? decided : []),
            ],
        };
    });
    folderSettingsCache.clear();
    folderSettingsTextReads.clear();
}

/** `code` isn't on the PATH of every Mac install, so macOS opens VS Code by its bundle id. */
const editorOpenCommands: Readonly<
    Record<
        OperatingSystem,
        [
            string,
            ...string[],
        ]
    >
> = {
    [OperatingSystem.Mac]: [
        'open',
        '-b',
        'com.microsoft.VSCode',
    ],
    [OperatingSystem.Linux]: [
        'code',
    ],
    [OperatingSystem.Windows]: [
        'cmd',
        '/c',
        'code',
    ],
};

/** Opens the settings file at `path` in VS Code. Rejects any path not named like a settings file. */
export async function openFolderSettingsFile(path: string) {
    if (
        !isAbsolute(path) ||
        !deduceFileType(path) ||
        path !== join(dirname(dirname(path)), agentStormConfigBaseName) + extname(path)
    ) {
        throw new Error(`'${path}' is not an Agent Storm settings file.`);
    }
    const [
        command,
        ...args
    ] = editorOpenCommands[currentOperatingSystem];
    await runCommand(
        command,
        [
            ...args,
            path,
        ],
        {
            timeout: {
                seconds: 30,
            },
        },
    );
}
