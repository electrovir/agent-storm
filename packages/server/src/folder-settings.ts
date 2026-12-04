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
import {extractErrorMessage, log, omitObjectKeys} from '@augment-vir/common';
import {currentOperatingSystem, OperatingSystem} from '@augment-vir/node';
import {isReviewFolder, normalizePath, runCommand, tryGit} from 'agent-storm-util';
import {
    ConfigFileType,
    deduceFileType,
    findConfigFile,
    findConfigFilesUpward,
    MultipleConfigFilesError,
    parseConfigContents,
    rawFileContentParsers,
    type FindConfigFilesUpwardParams,
} from 'config-vir';
import {type AnyDuration} from 'date-vir';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, extname, isAbsolute, join, resolve} from 'node:path';
import {assertValidShape} from 'object-shape-tester';
import {loadAppState, updateAppState} from './app-state.js';

type DecidedFolderSettings = typeof decidedFolderSettingsShape.runtimeType;

type FolderSettingsDecisions = Readonly<{
    approvals: ReadonlyArray<Readonly<DecidedFolderSettings>>;
    denials: ReadonlyArray<Readonly<DecidedFolderSettings>>;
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
    Promise<Pick<FolderSettingsFile, 'text' | 'contentHash'>>
>();

function readFolderSettingsText(path: string) {
    const pending = folderSettingsTextReads.get(path);
    if (pending) {
        return pending;
    }
    const read = readFile(path, 'utf8')
        .catch(() => '')
        .then((text) => {
            return {
                text,
                contentHash: text ? hashText(text) : '',
            };
        })
        .finally(() => {
            if (folderSettingsTextReads.get(path) === read) {
                folderSettingsTextReads.delete(path);
            }
        });
    folderSettingsTextReads.set(path, read);
    return read;
}

/**
 * Each TS or JS settings file is run once per text, so a change to a file it imports isn't seen
 * until its own text changes. A failed run is cached too, so it sticks until the file's text
 * changes. `parseConfigContents` runs them with tsx's `tsImport`, which leaves its module hooks
 * installed after every call. Rerun on each folder sweep, the nested `require` hooks overflow the
 * stack of every later `require.resolve` in the server, which the Claude Agent SDK reports as its
 * binary not being installed.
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
    const parsed = parseConfigContents({
        configPath: path,
    });
    executableSettingsCache.set(path, {
        contentHash,
        parsed,
    });
    return parsed;
}

/**
 * The `origin` URL of the repo holding `folder`, without its protocol, user, port, or `.git`, so
 * the SSH and HTTPS forms of one repo match. Empty when there's no `origin`.
 */
async function readRemoteUrl(folder: string) {
    return (
        (
            await tryGit(folder, [
                'remote',
                'get-url',
                'origin',
            ])
        )
            ?.trim()
            .replace(/^[a-z][a-z\d+.-]*:\/\//i, '')
            .replace(/^[^@/]+@/, '')
            .replace(/^([^/:]+):(?:\d+\/)?/, '$1/')
            .replace(/\/$/, '')
            .replace(/\.git$/, '')
            .toLowerCase() || ''
    );
}

/** Whether `decision` was made on a copy of the repo `path` is in. */
function isSameRepo({
    decision,
    path,
    remoteUrl,
}: Readonly<{
    decision: Readonly<DecidedFolderSettings>;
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
        function matchesRepo(decision: Readonly<DecidedFolderSettings>) {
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
        const repoApprovals = approvals.filter(matchesRepo);
        if (contentHash && repoApprovals.some((approval) => approval.contentHash === contentHash)) {
            return FolderSettingsApproval.Approved;
        } else if (
            contentHash &&
            denials.some((decision) => {
                return decision.contentHash === contentHash && matchesRepo(decision);
            })
        ) {
            return FolderSettingsApproval.Denied;
        } else {
            return repoApprovals.length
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
            : assertWrap.isDefined(rawFileContentParsers[assertWrap.isDefined(fileType)])({
                  rawContents: text,
              });
        assertValidShape(parsed, agentStormConfigShape, {}, 'Invalid Agent Storm config.');
        /** These fields run commands, so they're held back until the user approves the file. */
        const commandFields = [
            parsed.postWorktreeCmd ? 'postWorktreeCmd' : '',
            parsed.review?.initCmd ? 'review.initCmd' : '',
        ].filter(check.isTruthy);
        const approval =
            executableApproval ||
            (commandFields.length
                ? findApproval(await readApprovalRemoteUrl())
                : FolderSettingsApproval.NotNeeded);
        const isHeldBack =
            approval !== FolderSettingsApproval.NotNeeded &&
            approval !== FolderSettingsApproval.Approved;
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
                    ? `Ignored, since you denied this file: ${commandFields.join(', ')}.`
                    : `Ignored until you approve this file, since they run commands: ${commandFields.join(', ')}.`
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
    const state = await loadAppState();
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
    approvals: ReadonlyArray<Readonly<DecidedFolderSettings>>;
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
                  folderSettings: lastApproval.folderSettings,
                  problem: '',
              },
          ]
        : [];
}

/**
 * Every `.agent-storm/agent-storm.config.*` file from `folder` up to the home folder, nearest
 * first. The home folder's own is skipped: `~/.agent-storm` is Agent Storm's data folder, not a
 * folder's. A PR's review copy gets its repo's last approved settings instead of its own files.
 */
export async function readFolderSettingsFiles({
    folder,
    decisions,
    findPaths = findConfigFilesUpward,
}: Readonly<{
    folder: string;
    decisions?: FolderSettingsDecisions | undefined;
    findPaths?: typeof findConfigFilesUpward | undefined;
}>): Promise<FolderSettingsFile[]> {
    if (isReviewFolder(folder)) {
        return await readReviewFolderSettings({
            folder,
            approvals: (decisions || (await loadFolderSettingsDecisions())).approvals,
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
    const paths = await findPaths({
        startDirectory: folder,
        stopDirectory: home,
        baseName: agentStormConfigBaseName,
    }).catch(describeProblem);
    if (!check.isArray(paths)) {
        return [
            paths,
        ];
    }
    const settingsPaths = paths.filter((path) => dirname(dirname(path)) !== home);
    if (!settingsPaths.length) {
        return [];
    }
    const settingsDecisions = decisions || (await loadFolderSettingsDecisions());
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

const folderSettingsCache = new Map<
    string,
    {
        expiresAtMs: number;
        files: Promise<FolderSettingsFile[]>;
    }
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
    const entries = (
        await Promise.all(
            approvedFiles
                .filter((file) => {
                    return !approvals.some((approval) => {
                        return (
                            approval.path === file.path &&
                            approval.contentHash === file.contentHash &&
                            !!approval.folderSettings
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

function loadFolderSettingsFiles(
    normalizedFolder: string,
    findPaths?: typeof findConfigFilesUpward,
) {
    const now = Date.now();
    const cached = folderSettingsCache.get(normalizedFolder);
    if (cached && cached.expiresAtMs > now) {
        return cached.files;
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
    const files = readFolderSettingsFiles({
        folder: normalizedFolder,
        findPaths,
    }).then(async (readFiles) => {
        await saveApprovedSettings(readFiles).catch((error: unknown) => {
            log.warning(`Couldn't save approved folder settings: ${extractErrorMessage(error)}`);
        });
        return readFiles;
    });
    folderSettingsCache.set(normalizedFolder, {
        expiresAtMs: now + folderSettingsCacheDuration.milliseconds,
        files,
    });
    files.catch(() => {
        if (folderSettingsCache.get(normalizedFolder)?.files === files) {
            folderSettingsCache.delete(normalizedFolder);
        }
    });
    return files;
}

/** The settings of each of `folder`'s valid settings files, nearest first. */
export async function loadFolderSettings(folder: string): Promise<AgentStormConfig[]> {
    return (await loadFolderSettingsFiles(normalizePath(folder)))
        .map((file) => file.folderSettings)
        .filter(check.isTruthy);
}

/** Shares settings searches for common ancestor directories within one poll. */
export async function readFoldersWithSettingsApproval(
    folders: ReadonlyArray<Readonly<FolderInfo>>,
) {
    const readsByDirectory = new Map<string, ReturnType<typeof findConfigFilesUpward>>();

    /**
     * Stands in for `findConfigFilesUpward`, which searches each folder's ancestors from scratch
     * and has no way to share a directory's search with other folders. Recursive, so its return
     * type can't be inferred.
     */
    function findPaths({
        startDirectory,
        stopDirectory,
        baseName,
    }: Readonly<FindConfigFilesUpwardParams>): ReturnType<typeof findConfigFilesUpward> {
        const directory = resolve(startDirectory);
        const cached = readsByDirectory.get(directory);
        if (cached) {
            return cached;
        }
        const parent = dirname(directory);
        const localPathRead = findConfigFile({
            directory,
            baseName,
        });
        const inheritedPathsRead =
            directory === resolve(stopDirectory) || directory === parent
                ? []
                : findPaths({
                      startDirectory: parent,
                      stopDirectory,
                      baseName,
                  });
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
        readsByDirectory.set(directory, paths);
        return paths;
    }

    return await Promise.all(
        folders.map(async (folder) => {
            const normalizedFolder = normalizePath(folder.path);
            return {
                folder,
                hasUnapprovedSettings:
                    !isReviewFolder(normalizedFolder) &&
                    (await loadFolderSettingsFiles(normalizedFolder, findPaths)).some(
                        ({contentHash, approval}) => {
                            return (
                                !!contentHash && approval === FolderSettingsApproval.NeedsApproval
                            );
                        },
                    ),
            };
        }),
    );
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
    function isThisRepo(entry: Readonly<DecidedFolderSettings>) {
        return isSameRepo({
            decision: entry,
            path,
            remoteUrl,
        });
    }
    function isThisText(entry: Readonly<DecidedFolderSettings>) {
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
