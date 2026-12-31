// cspell:words agy ccpa cloudsdk crashpad genai pbtxt pingdotgg pythonunbuffered vertexai
import {omitObjectKeys} from '@augment-vir/common';
import {hasErrorCode} from 'agent-storm-util';
import {lstat, mkdir, readdir, readFile, readlink, rm, symlink, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {checkValidShape, defineShape} from 'object-shape-tester';
import {agentStormSkillsDir} from '../agent-storm-skills.js';
import {agentToolServerName} from '../agent-tool-server.js';
import {agentToolInstructions} from '../agent-tools.js';
import {filterStringEnv} from './provider-session.js';

/**
 * Every `agy` Agent Storm runs gets a Gemini home of its own under Agent Storm's data folder, laid
 * out as T3 Code lays out its Antigravity profiles (`pingdotgg/t3code`
 * `apps/server/src/provider/antigravityAuthSupport.ts`). Conversations link back to `~/.gemini`, so
 * any login resumes any thread, and the user's own `agy` sees them.
 */
export function findSharedAntigravityHome() {
    return join(homedir(), '.gemini');
}

/** The folder in a Gemini home `agy` keeps its data in, which `--app-data-dir` defaults to. */
export const antigravityAppDataDirName = 'antigravity-cli';

/** The folder under Agent Storm's data folder that holds each saved plan login's Gemini home. */
export const antigravityPlanHomesDirName = 'antigravity-plans';

/** The Gemini home the user's own Google login runs in. */
export function findAntigravityUserLoginHome(dataDir: string) {
    return join(dataDir, 'antigravity-user-login');
}

/** Where `agy` puts its built-in skills in a Gemini home. */
export function findAntigravityBuiltinSkillsDirInHome(home: string) {
    return join(home, antigravityAppDataDirName, 'builtin', 'skills');
}

/** Where `agy` keeps a conversation, which a session resumes by. */
const conversationDirNames = [
    'conversations',
    'brain',
    'annotations',
];

/** The user's own instructions and skills, linked into each home when `~/.gemini` has them. */
const userEntryPaths = [
    join('config', 'skills'),
    join('config', 'skills.json'),
    join(antigravityAppDataDirName, 'skills'),
    'AGENTS.md',
    'GEMINI.md',
];

/** Environment variables that would make `agy` log in some other way than its home says. */
const loginEnvNames = [
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'GOOGLE_CLOUD_PROJECT',
    'GOOGLE_CLOUD_LOCATION',
    'GOOGLE_CLOUD_QUOTA_PROJECT',
    'GOOGLE_GENAI_USE_VERTEXAI',
    'GCLOUD_PROJECT',
    'CLOUDSDK_CORE_PROJECT',
    'AGY_ACP_CCPA_PROJECT',
    'AGY_ACP_ENABLE_OAUTH',
    'GEMINI_HOME',
    'AGY_ACP_FORCE_FILE_STORAGE',
    'AGY_CLI_DISABLE_AUTO_UPDATE',
    'BROWSER',
    'PYTHONUNBUFFERED',
    'ELECTRON_RUN_AS_NODE',
    'CHROME_CRASHPAD_PIPE_NAME',
];

export enum AntigravityLoginKind {
    /** The user's own Google login, which `agy` keeps in one keychain entry for every home. */
    UserLogin = 'userLogin',
    /** A Google login of its own, kept in a file in its home. */
    Plan = 'plan',
    ApiKey = 'apiKey',
}

/** Which Google login an `agy` process uses, and the Gemini home it runs in. */
export type AntigravityLogin = Readonly<{
    kind: AntigravityLoginKind;
    home: string;
    /** Set only for `ApiKey`. */
    apiKey: string | undefined;
}>;

const loginKinds: Readonly<
    Record<
        AntigravityLoginKind,
        Readonly<{
            /** What `authenticate` and the home's settings call the login. */
            authMethodId: string;
            createEnv(
                params: Readonly<{
                    login: AntigravityLogin;
                    env: Readonly<Record<string, string>>;
                }>,
            ): Record<string, string>;
        }>
    >
> = {
    [AntigravityLoginKind.UserLogin]: {
        authMethodId: 'oauth-personal',
        createEnv() {
            return {};
        },
    },
    [AntigravityLoginKind.Plan]: {
        authMethodId: 'oauth-personal',
        createEnv({env}) {
            return {
                AGY_ACP_FORCE_FILE_STORAGE: '1',
                /**
                 * Outside SSH, `agy` keeps a Google login in the keychain entry every home shares,
                 * which would sign the user's own `agy` in to this plan.
                 */
                SSH_CONNECTION: env.SSH_CONNECTION || '127.0.0.1 0 127.0.0.1 0',
            };
        },
    },
    [AntigravityLoginKind.ApiKey]: {
        authMethodId: 'gemini-api-key',
        createEnv({login}) {
            return {
                AGY_ACP_FORCE_FILE_STORAGE: '1',
                GEMINI_API_KEY: login.apiKey || '',
            };
        },
    },
};

/** What `authenticate` takes as `methodId` for `login`. */
export function findAntigravityAuthMethodId(login: AntigravityLogin) {
    return loginKinds[login.kind].authMethodId;
}

/**
 * The login a thread's owner env picks: an API key, a plan login's home, or else the user's own
 * Google login.
 */
export function findAntigravityLogin({
    dataDir,
    ownerEnv,
}: Readonly<{
    dataDir: string;
    ownerEnv: Readonly<Record<string, string>>;
}>) {
    const apiKey = ownerEnv.GEMINI_API_KEY || ownerEnv.GOOGLE_API_KEY;
    if (apiKey) {
        return {
            kind: AntigravityLoginKind.ApiKey,
            home: join(dataDir, 'antigravity-api-key'),
            apiKey,
        };
    } else if (ownerEnv.GEMINI_HOME) {
        return {
            kind: AntigravityLoginKind.Plan,
            home: ownerEnv.GEMINI_HOME,
            apiKey: undefined,
        };
    } else {
        return {
            kind: AntigravityLoginKind.UserLogin,
            home: findAntigravityUserLoginHome(dataDir),
            apiKey: undefined,
        };
    }
}

/** The environment `agy` runs with for `login`, built on `env`. */
export function createAntigravityEnv({
    env,
    login,
}: Readonly<{
    env: Readonly<Record<string, string | undefined>>;
    login: AntigravityLogin;
}>) {
    const stringEnv = filterStringEnv(env);
    return {
        ...omitObjectKeys(stringEnv, loginEnvNames),
        GEMINI_HOME: login.home,
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
        PYTHONUNBUFFERED: '1',
        ...loginKinds[login.kind].createEnv({
            login,
            env: stringEnv,
        }),
    };
}

function ignoreMissing(error: unknown): undefined {
    if (hasErrorCode(error, 'ENOENT')) {
        return undefined;
    }
    throw error;
}

async function linkEntry({target, linkPath}: Readonly<{target: string; linkPath: string}>) {
    const stats = await lstat(linkPath).catch(ignoreMissing);
    if (stats?.isSymbolicLink()) {
        if (resolve(dirname(linkPath), await readlink(linkPath)) === target) {
            return;
        }
        await rm(linkPath, {
            force: true,
        });
    } else if (stats) {
        /** What `agy` wrote there before it was linked stays its own, unless there's nothing. */
        if (!stats.isDirectory() || (await readdir(linkPath)).length) {
            return;
        }
        await rm(linkPath, {
            recursive: true,
            force: true,
        });
    }
    await mkdir(dirname(linkPath), {
        recursive: true,
    });
    await symlink(target, linkPath).catch((error: unknown) => {
        /** Another session in the same home linked it first. */
        if (!hasErrorCode(error, 'EEXIST')) {
            throw error;
        }
    });
}

/** Links a user entry when `~/.gemini` has it, and drops a link to one it no longer has. */
async function linkUserEntry({target, linkPath}: Readonly<{target: string; linkPath: string}>) {
    if (await lstat(target).catch(ignoreMissing)) {
        await linkEntry({
            target,
            linkPath,
        });
    } else if ((await lstat(linkPath).catch(ignoreMissing))?.isSymbolicLink()) {
        await rm(linkPath, {
            force: true,
        });
    }
}

const savedSettingsShape = defineShape({});

/** Keeps whatever else `agy` saved in the home's settings, setting only how it logs in. */
async function writeLoginSettings(login: AntigravityLogin) {
    const settingsPath = join(login.home, antigravityAppDataDirName, 'settings.json');
    const saved: unknown = await readFile(settingsPath, 'utf8')
        .then((contents): unknown => JSON.parse(contents))
        .catch(() => undefined);
    await writeFile(
        settingsPath,
        JSON.stringify(
            {
                ...(checkValidShape(saved, savedSettingsShape) ? saved : {}),
                auth: {
                    type: findAntigravityAuthMethodId(login),
                },
            },
            undefined,
            4,
        ),
    );
}

const blockAskQuestionScriptName = 'block-ask-question.mjs';

const askUserDirections = `Call Agent Storm's \`ask_user\` MCP tool (\`call_mcp_tool\` with \`ServerName: "${agentToolServerName}"\` and \`ToolName: "ask_user"\`; read \`<appDataDir>/mcp/${agentToolServerName}/ask_user.json\` for its schema), and end your turn immediately after calling it without repeating the questions in your reply.`;

const blockAskQuestionReason = [
    'Do not use ask_question in Agent Storm.',
    askUserDirections,
].join(' ');

const antigravityAgentStormRules = [
    '# Agent Storm',
    '',
    agentToolInstructions,
    '',
    `Never call Antigravity's built-in \`ask_question\` tool. Whenever you need the user to answer a question, make a choice, or approve something, use \`ask_user\` instead. ${askUserDirections}`,
    '',
].join('\n');

/**
 * Installs an Antigravity plugin in `login`'s home so `agy` loads Agent Storm's tool instructions
 * up front (which `agy` otherwise keeps lazy in `instructions.md`) and blocks Antigravity's
 * built-in `ask_question` tool in favor of Agent Storm's `ask_user` MCP tool.
 */
async function writeAgentStormPlugin(login: AntigravityLogin) {
    const pluginDir = join(login.home, 'config', 'plugins', agentToolServerName);
    const rulesDir = join(pluginDir, 'rules');
    await mkdir(rulesDir, {
        recursive: true,
    });
    const denyPayload = JSON.stringify({
        decision: 'deny',
        reason: blockAskQuestionReason,
    });
    await Promise.all([
        writeFile(
            join(pluginDir, 'plugin.json'),
            JSON.stringify(
                {
                    name: agentToolServerName,
                },
                undefined,
                4,
            ),
        ),
        writeFile(join(rulesDir, 'AGENTS.md'), antigravityAgentStormRules),
        writeFile(
            join(pluginDir, blockAskQuestionScriptName),
            `process.stdout.write(${JSON.stringify(denyPayload + '\n')});\n`,
        ),
        writeFile(
            join(pluginDir, 'hooks.json'),
            JSON.stringify(
                {
                    [agentToolServerName]: {
                        PreToolUse: [
                            {
                                matcher: 'ask_question',
                                hooks: [
                                    {
                                        type: 'command',
                                        command: `${JSON.stringify(process.execPath)} ./${blockAskQuestionScriptName}`,
                                    },
                                ],
                            },
                        ],
                    },
                },
                undefined,
                4,
            ),
        ),
    ]);
}

/**
 * Readies `login`'s home before `agy` runs in it: its login settings, Agent Storm's plugin, links
 * to the shared conversations and the user's own instructions and skills, and Agent Storm's skills.
 * Run before each start, which picks up what changed in `~/.gemini` since.
 */
export async function prepareAntigravityHome(login: AntigravityLogin) {
    const sharedHome = findSharedAntigravityHome();
    if (resolve(sharedHome) === resolve(login.home)) {
        throw new Error(`Agent Storm can't run Antigravity in its own folder, '${sharedHome}'.`);
    }
    await mkdir(join(login.home, antigravityAppDataDirName), {
        recursive: true,
    });
    await Promise.all([
        writeLoginSettings(login),
        writeAgentStormPlugin(login),
        ...conversationDirNames.map(async (name) => {
            const target = join(sharedHome, antigravityAppDataDirName, name);
            await mkdir(target, {
                recursive: true,
            });
            await linkEntry({
                target,
                linkPath: join(login.home, antigravityAppDataDirName, name),
            });
        }),
        ...userEntryPaths.map(async (path) => {
            await linkUserEntry({
                target: join(sharedHome, path),
                linkPath: join(login.home, path),
            });
        }),
        linkEntry({
            target: agentStormSkillsDir,
            linkPath: join(login.home, 'skills'),
        }),
    ]);
}

/** Deletes a conversation `agy` saved, such as one only started to list models. */
export async function removeAntigravityConversation({
    home,
    sessionId,
}: Readonly<{
    home: string;
    sessionId: string;
}>) {
    /** Runs in a `finally`, so an id that isn't a single path segment is skipped, not thrown. */
    if (
        !sessionId ||
        basename(sessionId) !== sessionId ||
        sessionId === '.' ||
        sessionId === '..'
    ) {
        return;
    }
    const appDataDir = join(home, antigravityAppDataDirName);
    await Promise.all(
        [
            /** Along with the SQLite journal files an open conversation has beside it. */
            ...[
                '',
                '-wal',
                '-shm',
            ].map((suffix) => join(appDataDir, 'conversations', `${sessionId}.db${suffix}`)),
            join(appDataDir, 'brain', sessionId),
            join(appDataDir, 'annotations', `${sessionId}.pbtxt`),
        ].map(async (path) => {
            await rm(path, {
                recursive: true,
                force: true,
            });
        }),
    );
}
