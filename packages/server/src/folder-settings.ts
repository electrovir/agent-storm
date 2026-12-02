import {
    FolderSettingsApproval,
    FolderSettingsDecision,
    type decidedFolderSettingsShape,
} from '@agent-storm/common';
import {
    agentStormConfigBaseName,
    agentStormConfigShape,
    type AgentStormConfig,
} from '@agent-storm/config';
import {assertWrap, check} from '@augment-vir/assert';
import {extractErrorMessage, omitObjectKeys} from '@augment-vir/common';
import {currentOperatingSystem, OperatingSystem} from '@augment-vir/node';
import {normalizePath, runCommand, tryGit} from 'agent-storm-util';
import {
    ConfigFileType,
    deduceFileType,
    findConfigFilesUpward,
    MultipleConfigFilesError,
    parseConfigContents,
    rawFileContentParsers,
} from 'config-vir';
import {convertDuration, type AnyDuration} from 'date-vir';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, extname, isAbsolute, join} from 'node:path';
import {assertValidShape} from 'object-shape-tester';
import {loadAppState, updateAppState} from './app-state.js';

type DecidedFolderSettings = typeof decidedFolderSettingsShape.runtimeType;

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
 * them.
 */
const executableFileTypes: ReadonlyArray<ConfigFileType> = [
    ConfigFileType.Ts,
    ConfigFileType.Js,
];

function hashText(text: string) {
    return createHash('sha256').update(text).digest('hex');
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

function findApproval({
    isApprovalNeeded,
    isApproved,
    wasApproved,
    isDenied,
}: Readonly<{
    isApprovalNeeded: boolean;
    isApproved: boolean;
    /** Whether the user approved other text for this file. */
    wasApproved: boolean;
    isDenied: boolean;
}>) {
    if (!isApprovalNeeded) {
        return FolderSettingsApproval.NotNeeded;
    } else if (isApproved) {
        return FolderSettingsApproval.Approved;
    } else if (isDenied) {
        return FolderSettingsApproval.Denied;
    } else if (wasApproved) {
        return FolderSettingsApproval.Changed;
    } else {
        return FolderSettingsApproval.NeedsApproval;
    }
}

async function readFolderSettingsFile({
    path,
    remoteUrl,
    approvals,
    denials,
}: Readonly<{
    path: string;
    remoteUrl: string;
    approvals: ReadonlyArray<Readonly<DecidedFolderSettings>>;
    denials: ReadonlyArray<Readonly<DecidedFolderSettings>>;
}>): Promise<FolderSettingsFile> {
    const fileType = deduceFileType(path);
    const isExecutable = !fileType || executableFileTypes.includes(fileType);
    const text = await readFile(path, 'utf8').catch(() => '');
    const contentHash = text ? hashText(text) : '';
    /**
     * Every clone and worktree of a repo has its own copy of its settings file, so a decision on
     * its text covers all of them. It doesn't cover the same text in another repo, where a TS
     * settings file's imports are other files.
     */
    const repoApprovals = approvals.filter((decision) => {
        return isSameRepo({
            decision,
            path,
            remoteUrl,
        });
    });
    const isApproved =
        !!contentHash && repoApprovals.some((approval) => approval.contentHash === contentHash);
    const isDenied =
        !!contentHash &&
        denials.some((decision) => {
            return (
                decision.contentHash === contentHash &&
                isSameRepo({
                    decision,
                    path,
                    remoteUrl,
                })
            );
        });
    const approvalFacts = {
        isApproved,
        wasApproved: !!repoApprovals.length,
        isDenied,
    };
    const base = {
        path,
        text,
        contentHash,
    };
    if (isExecutable && !isApproved) {
        return {
            ...base,
            approval: findApproval({
                isApprovalNeeded: true,
                ...approvalFacts,
            }),
            folderSettings: undefined,
            problem: isDenied
                ? 'Not read, since you denied it.'
                : "Not read until you approve it, since TS and JS settings files run code when they're read.",
        };
    }
    try {
        const parsed: unknown = isExecutable
            ? await parseConfigContents({
                  configPath: path,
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
        const approval = findApproval({
            isApprovalNeeded: isExecutable || !!commandFields.length,
            ...approvalFacts,
        });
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
            approval: findApproval({
                isApprovalNeeded: isExecutable,
                ...approvalFacts,
            }),
            folderSettings: undefined,
            problem: extractErrorMessage(error),
        };
    }
}

/** Every folder settings file the user approved or denied, as its text was then. */
export async function loadFolderSettingsDecisions() {
    const state = await loadAppState();
    return {
        approvals: state.approvedFolderSettings || [],
        denials: state.deniedFolderSettings || [],
    };
}

/**
 * Every `.agent-storm/agent-storm.config.*` file from `folder` up to the home folder, nearest
 * first. The home folder's own is skipped: `~/.agent-storm` is Agent Storm's data folder, not a
 * folder's.
 */
export async function readFolderSettingsFiles({
    folder,
    approvals,
    denials,
}: Readonly<{
    folder: string;
    approvals: ReadonlyArray<Readonly<DecidedFolderSettings>>;
    denials: ReadonlyArray<Readonly<DecidedFolderSettings>>;
}>): Promise<FolderSettingsFile[]> {
    const home = homedir();
    try {
        const paths = await findConfigFilesUpward({
            startDirectory: folder,
            stopDirectory: home,
            baseName: agentStormConfigBaseName,
        });
        return await Promise.all(
            paths
                .filter((path) => dirname(dirname(path)) !== home)
                .map(async (path) => {
                    return await readFolderSettingsFile({
                        path,
                        remoteUrl: await readRemoteUrl(dirname(dirname(path))),
                        approvals,
                        denials,
                    });
                }),
        );
    } catch (error) {
        return [
            {
                path:
                    error instanceof MultipleConfigFilesError
                        ? error.configPaths.join(', ')
                        : folder,
                text: '',
                contentHash: '',
                approval: FolderSettingsApproval.NotNeeded,
                folderSettings: undefined,
                problem: `None of this folder's settings files apply: ${extractErrorMessage(error)}`,
            },
        ];
    }
}

/**
 * How long a folder's settings files are trusted before they're read again. The folder sweep asks
 * for every folder on each pass, so this keeps an idle app from rereading them constantly.
 */
const folderSettingsCacheDuration: AnyDuration = {
    seconds: 30,
};

const folderSettingsCache = new Map<
    string,
    {
        readAtMs: number;
        files: Promise<FolderSettingsFile[]>;
    }
>();

async function loadFolderSettingsFiles(folder: string) {
    const key = normalizePath(folder);
    const cached = folderSettingsCache.get(key);
    if (
        cached &&
        Date.now() - cached.readAtMs <
            convertDuration(folderSettingsCacheDuration, {
                milliseconds: true,
            }).milliseconds
    ) {
        return await cached.files;
    }
    const files = loadFolderSettingsDecisions().then(async (decisions) => {
        return await readFolderSettingsFiles({
            folder: key,
            ...decisions,
        });
    });
    folderSettingsCache.set(key, {
        readAtMs: Date.now(),
        files,
    });
    try {
        return await files;
    } catch (error) {
        if (folderSettingsCache.get(key)?.files === files) {
            folderSettingsCache.delete(key);
        }
        throw error;
    }
}

/** The settings of each of `folder`'s valid settings files, nearest first. */
export async function loadFolderSettings(folder: string): Promise<AgentStormConfig[]> {
    return (await loadFolderSettingsFiles(folder))
        .map((file) => file.folderSettings)
        .filter(check.isTruthy);
}

/** Whether one of `folder`'s settings files waits on the user's approval. */
export async function hasUnapprovedFolderSettings(folder: string) {
    return (await loadFolderSettingsFiles(folder)).some((file) => {
        return (
            !!file.contentHash &&
            (file.approval === FolderSettingsApproval.NeedsApproval ||
                file.approval === FolderSettingsApproval.Changed)
        );
    });
}

/**
 * Approves or denies the settings file at `path` as its text is now, or forgets that decision.
 * Either decision covers this text in every copy of the repo, but approval doesn't cover files a TS
 * or JS settings file imports. Other text the user approved for the repo stays approved, so copies
 * on older branches keep working.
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
    function isThisText(entry: Readonly<DecidedFolderSettings>) {
        return (
            entry.contentHash === contentHash &&
            isSameRepo({
                decision: entry,
                path,
                remoteUrl,
            })
        );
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
                ...(state.approvedFolderSettings || []).filter((entry) => !isThisText(entry)),
                ...(decision === FolderSettingsDecision.Approve ? decided : []),
            ],
            deniedFolderSettings: [
                ...(state.deniedFolderSettings || []).filter((entry) => !isThisText(entry)),
                ...(decision === FolderSettingsDecision.Deny ? decided : []),
            ],
        };
    });
    folderSettingsCache.clear();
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
