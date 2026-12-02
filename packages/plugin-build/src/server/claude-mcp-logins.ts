// cspell:word securestorage
import {check} from '@augment-vir/assert';
import {
    awaitedForEach,
    extractErrorMessage,
    getObjectTypedEntries,
    getObjectTypedKeys,
    log,
    removeDuplicates,
    typedObjectFromEntries,
    type MaybePromise,
} from '@augment-vir/common';
import {
    discoverAuthorizationServerMetadata,
    refreshAuthorization,
} from '@modelcontextprotocol/sdk/client/auth.js';
import {type OAuthTokens} from '@modelcontextprotocol/sdk/shared/auth.js';
import {runCommand, writeFileAtomically} from 'agent-storm-util';
import {convertDuration} from 'date-vir';
import {createHash} from 'node:crypto';
import {mkdir, readFile, rmdir, stat} from 'node:fs/promises';
import {homedir, userInfo} from 'node:os';
import {join} from 'node:path';
import {
    checkValidShape,
    checkWrapValidShape,
    defineShape,
    nullableShape,
    recordShape,
    unknownShape,
} from 'object-shape-tester';

const exitErrorShape = defineShape({
    code: unknownShape(),
});

/**
 * The parts of a Claude MCP login this reads. Claude Code keeps more, which are copied along
 * untouched.
 */
const mcpLoginShape = defineShape({
    serverUrl: '',
    serverName: nullableShape(''),
    clientId: nullableShape(''),
    clientSecret: nullableShape(''),
    accessToken: nullableShape(''),
    refreshToken: nullableShape(''),
    /** Milliseconds since the epoch. */
    expiresAt: nullableShape(0),
    discoveryState: nullableShape({
        authorizationServerUrl: nullableShape(''),
    }),
});

/** One MCP server's login, as Claude Code saves it. */
export type McpLogin = typeof mcpLoginShape.runtimeType;

const claudeCredentialsShape = defineShape({
    mcpOAuth: nullableShape(
        recordShape({
            keys: '',
            values: unknownShape(),
        }),
    ),
});

/** Everything in one of Claude Code's login entries, keyed by section. */
export type ClaudeCredentials = typeof claudeCredentialsShape.runtimeType;

type Env = Readonly<Record<string, string | undefined>>;

/**
 * Where a Claude Code run with `env` keeps its logins, found the way Claude Code finds it: `dir`
 * holds its MCP refresh locks, and on anything but macOS its `.credentials.json`; on macOS the
 * logins are the keychain entry `keychainService`.
 */
export function findClaudeCredentialsLocation(env: Env) {
    const secureStorageDir = env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
    const configDir = (env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')).normalize('NFC');
    const hashedDir = secureStorageDir == undefined ? configDir : secureStorageDir.normalize('NFC');
    const isHashed = secureStorageDir == undefined ? !!env.CLAUDE_CONFIG_DIR : !!secureStorageDir;
    return {
        dir:
            secureStorageDir == undefined
                ? configDir
                : (secureStorageDir || join(homedir(), '.claude')).normalize('NFC'),
        keychainService: [
            'Claude Code-credentials',
            isHashed ? `-${createHash('sha256').update(hashedDir).digest('hex').slice(0, 8)}` : '',
        ].join(''),
    };
}

/** The keychain account Claude Code files its logins under. */
function findKeychainAccount() {
    const name = process.env.USER || userInfo().username;
    return /^[a-zA-Z0-9._-]+$/.test(name) ? name : 'claude-code-user';
}

/** One copy of Claude Code's logins: the user's own, or a plan login's. */
type CredentialsStore = {
    /** Where Claude Code puts this copy's MCP refresh locks. */
    dir: string;
    /** Names the copy in logs. */
    label: string;
    /** Undefined when there is no copy, or it can't be read right now. */
    read(): Promise<string | undefined>;
    write(json: string): Promise<void>;
};

function createKeychainStore({
    dir,
    keychainService,
}: ReturnType<typeof findClaudeCredentialsLocation>) {
    const account = findKeychainAccount();
    async function read() {
        try {
            const {stdout} = await runCommand(
                'security',
                [
                    'find-generic-password',
                    '-a',
                    account,
                    '-w',
                    '-s',
                    keychainService,
                ],
                {
                    timeout: {
                        seconds: 10,
                    },
                },
            );
            const output = stdout.trim();
            /** `security` prints a password holding anything but plain ASCII as hex. */
            return /^([0-9a-f]{2})+$/.test(output)
                ? Buffer.from(output, 'hex').toString('utf8')
                : output;
        } catch {
            /** Missing (exit 44), or the keychain is locked (exit 36). */
            return undefined;
        }
    }
    return {
        dir,
        read,
        async write(json: string) {
            const hex = Buffer.from(json, 'utf8').toString('hex');
            const command = `add-generic-password -U -a "${account}" -s "${keychainService}" -X "${hex}"\n`;
            try {
                /**
                 * Through stdin, which keeps the login out of the process list. A line longer than
                 * `security -i` reads can't go that way, so it goes on the command line instead.
                 */
                await (command.length <= 4032
                    ? runCommand(
                          'security',
                          [
                              '-i',
                          ],
                          {
                              timeout: {
                                  seconds: 10,
                              },
                              stdin: command,
                          },
                      )
                    : runCommand(
                          'security',
                          [
                              'add-generic-password',
                              '-U',
                              '-a',
                              account,
                              '-s',
                              keychainService,
                              '-X',
                              hex,
                          ],
                          {
                              timeout: {
                                  seconds: 10,
                              },
                          },
                      ));
            } catch (error) {
                /** The failed command's own message would print the login. */
                // eslint-disable-next-line preserve-caught-error
                throw new Error(
                    `Saving keychain entry '${keychainService}' failed with exit code ${checkValidShape(error, exitErrorShape) ? String(error.code) : 'unknown'}.`,
                );
            }
            /** `security -i` exits 0 even when the command it read failed. */
            if (!check.jsonEquals(JSON.parse((await read()) || 'null'), JSON.parse(json))) {
                throw new Error(`Keychain entry '${keychainService}' didn't save.`);
            }
        },
    };
}

function createFileStore({dir}: ReturnType<typeof findClaudeCredentialsLocation>) {
    const path = join(dir, '.credentials.json');
    return {
        dir,
        async read() {
            return await readFile(path, 'utf8').catch(() => undefined);
        },
        async write(json: string) {
            await writeFileAtomically({
                path,
                contents: json,
                mode: 0o600,
            });
        },
    };
}

function createCredentialsStore({
    env,
    label,
}: Readonly<{env: Env; label: string}>): CredentialsStore {
    const location = findClaudeCredentialsLocation(env);
    return {
        ...(process.platform === 'darwin'
            ? createKeychainStore(location)
            : createFileStore(location)),
        label,
    };
}

/** A copy's logins, with its whole contents for writing it back. */
type CredentialsCopy = {
    credentials: ClaudeCredentials;
    logins: Record<string, McpLogin>;
};

async function readCopy(store: Readonly<CredentialsStore>): Promise<CredentialsCopy | undefined> {
    const json = await store.read();
    if (!json) {
        return undefined;
    }
    try {
        const credentials = checkWrapValidShape(JSON.parse(json), claudeCredentialsShape);
        /**
         * Newer Claude Code moves sections of a large entry into extra keychain entries this
         * doesn't know how to write back.
         */
        if (!credentials || 'keychainOverflow' in credentials) {
            return undefined;
        }
        return {
            credentials,
            logins: typedObjectFromEntries(
                getObjectTypedEntries(credentials.mcpOAuth || {}).flatMap(
                    ([
                        key,
                        value,
                    ]) => {
                        const login = checkWrapValidShape(value, mcpLoginShape);
                        return login
                            ? [
                                  [
                                      key,
                                      login,
                                  ] as const,
                              ]
                            : [];
                    },
                ),
            ),
        };
    } catch {
        return undefined;
    }
}

/** The signed-in copy whose access token lasts longest. Earlier copies win ties. */
function findNewestLogin(logins: ReadonlyArray<Readonly<McpLogin> | undefined>) {
    return logins.reduce<Readonly<McpLogin> | undefined>((newest, login) => {
        if (!login?.accessToken) {
            return newest;
        }
        return newest && (newest.expiresAt ?? Infinity) >= (login.expiresAt ?? Infinity)
            ? newest
            : login;
    }, undefined);
}

/**
 * Brings every copy of Claude Code's MCP logins to the newest one per MCP server. The first copy is
 * the user's own. A server the user signed out of since `previousOwnAccessTokens` (the user's
 * access tokens after the last sync) is signed out everywhere still holding the same login, while a
 * different login in another copy is taken as newer and comes back. Returns each copy's changes,
 * where `undefined` removes a server's login, and the newest login per server.
 */
export function findMcpLoginChanges({
    copies,
    previousOwnAccessTokens,
}: Readonly<{
    copies: ReadonlyArray<Readonly<Record<string, Readonly<McpLogin>>> | undefined>;
    previousOwnAccessTokens: Readonly<Record<string, string>>;
}>) {
    const keys = removeDuplicates(copies.flatMap((copy) => (copy ? getObjectTypedKeys(copy) : [])));
    const targets = keys.map((key) => {
        const ownLogin = copies[0]?.[key];
        const signedOutToken = ownLogin?.accessToken ? undefined : previousOwnAccessTokens[key];
        return {
            key,
            ownLogin,
            signedOutToken,
            newest: findNewestLogin(
                copies
                    .map((copy) => copy?.[key])
                    .filter((login) => !signedOutToken || login?.accessToken !== signedOutToken),
            ),
        };
    });
    return {
        copyChanges: copies.map((copy) => {
            return copy
                ? targets.reduce<Record<string, Readonly<McpLogin> | undefined>>(
                      (changes, {key, ownLogin, signedOutToken, newest}) => {
                          const current = copy[key];
                          const target =
                              newest ??
                              (signedOutToken && current?.accessToken === signedOutToken
                                  ? ownLogin
                                  : current);
                          return check.jsonEquals(current, target)
                              ? changes
                              : {
                                    ...changes,
                                    [key]: target,
                                };
                      },
                      {},
                  )
                : undefined;
        }),
        newestLogins: typedObjectFromEntries(
            targets.flatMap(({key, newest}) => {
                return newest
                    ? [
                          [
                              key,
                              newest,
                          ] as const,
                      ]
                    : [];
            }),
        ),
    };
}

/**
 * `fresh` with `changes` made, where `read` is the copy the changes came from. A server's login
 * that changed since `read` keeps its new value, since whoever changed it knew more. Undefined when
 * nothing is left to change.
 */
export function applyMcpLoginChanges({
    fresh,
    read,
    changes,
}: Readonly<{
    fresh: Readonly<ClaudeCredentials>;
    read: Readonly<ClaudeCredentials>;
    changes: Readonly<Record<string, Readonly<McpLogin> | undefined>>;
}>) {
    const keys = getObjectTypedKeys(changes).filter((key) => {
        return check.jsonEquals(fresh.mcpOAuth?.[key], read.mcpOAuth?.[key]);
    });
    if (!keys.length) {
        return undefined;
    }
    return {
        ...fresh,
        mcpOAuth: {
            ...fresh.mcpOAuth,
            ...typedObjectFromEntries(
                keys.map((key) => {
                    return [
                        key,
                        changes[key],
                    ] as const;
                }),
            ),
        },
    };
}

/**
 * Whether `login` is close enough to expiring to refresh. Claude Code refreshes a login shortly
 * before it expires, so this has to come first for Claude Code to pick up the refreshed copy.
 */
export function isMcpLoginExpiring({
    login,
    now,
}: Readonly<{
    login: Readonly<McpLogin>;
    now: number;
}>) {
    return (
        !!login.refreshToken &&
        login.expiresAt != undefined &&
        login.expiresAt - now <
            convertDuration(
                {
                    minutes: 10,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds
    );
}

/** `login` with refreshed `tokens`, saved the way Claude Code saves its own refreshes. */
export function createRefreshedMcpLogin({
    login,
    tokens,
    now,
}: Readonly<{
    login: Readonly<McpLogin>;
    tokens: Readonly<OAuthTokens>;
    now: number;
}>) {
    return {
        ...login,
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token || login.refreshToken,
        expiresAt:
            tokens.expires_in == undefined
                ? undefined
                : now +
                  convertDuration(
                      {
                          seconds: tokens.expires_in,
                      },
                      {
                          milliseconds: true,
                      },
                  ).milliseconds,
        scope: tokens.scope,
    };
}

/**
 * Takes the lock Claude Code takes (through `proper-lockfile`) before refreshing the MCP login
 * `key`, in every copy's folder. Returns its release, or undefined while anything else holds it.
 */
export async function lockMcpRefresh({
    dirs,
    key,
}: Readonly<{
    dirs: ReadonlyArray<string>;
    key: string;
}>) {
    const lockName = `mcp-refresh-${key.replace(/[^a-zA-Z0-9]/g, '_')}.lock.lock`;
    async function lock(path: string) {
        try {
            await mkdir(path);
            return true;
        } catch {
            /** `proper-lockfile` takes a lock untouched this long as left behind by a crash. */
            const lockStat = await stat(path).catch(() => undefined);
            if (
                !lockStat ||
                Date.now() - lockStat.mtimeMs <
                    convertDuration(
                        {
                            minutes: 1,
                        },
                        {
                            milliseconds: true,
                        },
                    ).milliseconds
            ) {
                return false;
            }
            await rmdir(path).catch(() => undefined);
            return await mkdir(path).then(
                () => true,
                () => false,
            );
        }
    }
    const locks = await Promise.all(
        removeDuplicates(dirs).map(async (dir) => {
            await mkdir(dir, {
                recursive: true,
            });
            const path = join(dir, lockName);
            return {
                path,
                isLocked: await lock(path),
            };
        }),
    );
    async function release() {
        await Promise.all(
            locks
                .filter(({isLocked}) => isLocked)
                .map(async ({path}) => {
                    await rmdir(path).catch(() => undefined);
                }),
        );
    }
    if (locks.every(({isLocked}) => isLocked)) {
        return release;
    }
    await release();
    return undefined;
}

/** Refreshes `login` with its MCP server's authorization server, as Claude Code would. */
async function requestRefresh(login: Readonly<McpLogin>) {
    if (!login.clientId || !login.refreshToken) {
        throw new Error('It has no client id or refresh token.');
    }
    const authorizationServerUrl =
        login.discoveryState?.authorizationServerUrl || new URL('/', login.serverUrl).href;
    async function fetchWithTimeout(url: string | URL, init?: RequestInit) {
        return await fetch(url, {
            ...init,
            signal: AbortSignal.timeout(
                convertDuration(
                    {
                        seconds: 15,
                    },
                    {
                        milliseconds: true,
                    },
                ).milliseconds,
            ),
        });
    }
    const metadata = await discoverAuthorizationServerMetadata(authorizationServerUrl, {
        fetchFn: fetchWithTimeout,
    });
    return await refreshAuthorization(authorizationServerUrl, {
        ...(metadata
            ? {
                  metadata,
              }
            : {}),
        clientInformation: {
            client_id: login.clientId,
            client_secret: login.clientSecret || undefined,
        },
        refreshToken: login.refreshToken,
        /** The MCP SDK takes a `URL` object. */
        // eslint-disable-next-line @virmator/prefer-parse-url
        resource: new URL(login.serverUrl),
        fetchFn: fetchWithTimeout,
    });
}

/**
 * Keeps the MCP logins of Claude plan logins the same as the user's own Claude Code's. Each plan
 * login is its own Claude Code login entry, and an MCP server can hand out a new refresh token on
 * every refresh that makes the old one stop working, so a copy that falls behind gets signed out.
 * Every pass copies each server's newest login to every copy, and refreshes a login about to expire
 * before any Claude Code would, under Claude Code's own refresh lock, so every copy gets the
 * result. A pass with no plan logins does nothing.
 */
export function startClaudeMcpLoginSync({
    readEnv,
    listPlanHomes,
}: Readonly<{
    /** The environment the user's own Claude Code runs with. */
    readEnv: () => Promise<Env>;
    listPlanHomes: () => MaybePromise<ReadonlyArray<string>>;
}>) {
    /** Mutated in place. */
    const state: {
        previousOwnAccessTokens: Record<string, string>;
        /** Refresh tokens that failed to refresh, by login, so they aren't tried every pass. */
        failedRefreshTokens: Record<string, string>;
        pass: Promise<void> | undefined;
    } = {
        previousOwnAccessTokens: {},
        failedRefreshTokens: {},
        pass: undefined,
    };

    async function writeChanges({
        store,
        copy,
        changes,
    }: Readonly<{
        store: Readonly<CredentialsStore>;
        copy: Readonly<CredentialsCopy> | undefined;
        changes: Readonly<Record<string, Readonly<McpLogin> | undefined>> | undefined;
    }>) {
        if (!copy || !changes || !getObjectTypedKeys(changes).length) {
            return;
        }
        try {
            const fresh = await readCopy(store);
            const updated =
                fresh &&
                applyMcpLoginChanges({
                    fresh: fresh.credentials,
                    read: copy.credentials,
                    changes,
                });
            if (updated) {
                await store.write(JSON.stringify(updated));
            }
        } catch (error) {
            log.warning(
                `Updating the MCP logins of ${store.label} failed: ${extractErrorMessage(error)}`,
            );
        }
    }

    async function refreshAhead({
        stores,
        key,
    }: Readonly<{
        stores: ReadonlyArray<Readonly<CredentialsStore>>;
        key: string;
    }>) {
        const release = await lockMcpRefresh({
            dirs: stores.map(({dir}) => dir),
            key,
        });
        if (!release) {
            return;
        }
        try {
            /** Another refresh may have finished before the lock was free. */
            const copies = await Promise.all(stores.map(readCopy));
            const login = findNewestLogin(copies.map((copy) => copy?.logins[key]));
            if (
                !copies[0] ||
                !login?.refreshToken ||
                !isMcpLoginExpiring({
                    login,
                    now: Date.now(),
                })
            ) {
                return;
            }
            const tokens = await requestRefresh(login).catch((error: unknown) => {
                state.failedRefreshTokens[key] = login.refreshToken || '';
                log.warning(
                    `Refreshing the MCP login for '${login.serverName || key}' early failed, so Claude Code will refresh it itself: ${extractErrorMessage(error)}`,
                );
                return undefined;
            });
            if (!tokens) {
                return;
            }
            const refreshed = createRefreshedMcpLogin({
                login,
                tokens,
                now: Date.now(),
            });
            /** In order, so the user's own copy saves first. */
            await awaitedForEach(stores, async (store, index) => {
                await writeChanges({
                    store,
                    copy: copies[index],
                    changes: {
                        [key]: refreshed,
                    },
                });
            });
        } finally {
            await release();
        }
    }

    async function sync() {
        const planHomes = await listPlanHomes();
        if (!planHomes.length) {
            return;
        }
        const env = await readEnv();
        const stores = [
            createCredentialsStore({
                env,
                label: 'your own Claude Code login',
            }),
            ...planHomes.map((planHome) => {
                return createCredentialsStore({
                    env: {
                        ...env,
                        CLAUDE_SECURESTORAGE_CONFIG_DIR: planHome,
                    },
                    label: `the Claude plan login in '${planHome}'`,
                });
            }),
        ];
        const copies = await Promise.all(stores.map(readCopy));
        if (!copies[0]) {
            return;
        }
        const {copyChanges, newestLogins} = findMcpLoginChanges({
            copies: copies.map((copy) => copy?.logins),
            previousOwnAccessTokens: state.previousOwnAccessTokens,
        });
        await Promise.all(
            stores.map(async (store, index) => {
                await writeChanges({
                    store,
                    copy: copies[index],
                    changes: copyChanges[index],
                });
            }),
        );
        state.previousOwnAccessTokens = typedObjectFromEntries(
            getObjectTypedEntries(newestLogins).map(
                ([
                    key,
                    login,
                ]) => {
                    return [
                        key,
                        login.accessToken || '',
                    ] as const;
                },
            ),
        );
        const now = Date.now();
        await awaitedForEach(
            getObjectTypedEntries(newestLogins).filter(
                ([
                    key,
                    login,
                ]) => {
                    return (
                        state.failedRefreshTokens[key] !== login.refreshToken &&
                        isMcpLoginExpiring({
                            login,
                            now,
                        })
                    );
                },
            ),
            async ([key]) => {
                await refreshAhead({
                    stores,
                    key,
                });
            },
        );
    }

    async function syncNow() {
        state.pass ||= sync()
            .catch((error: unknown) => {
                log.warning(`Syncing Claude MCP logins failed: ${extractErrorMessage(error)}`);
            })
            .finally(() => {
                state.pass = undefined;
            });
        await state.pass;
    }

    const interval = setInterval(
        () => {
            void syncNow();
        },
        convertDuration(
            {
                minutes: 1,
            },
            {
                milliseconds: true,
            },
        ).milliseconds,
    );

    return {
        /** Runs a pass, or waits for the one running. */
        syncNow,
        stop() {
            clearInterval(interval);
        },
    };
}
