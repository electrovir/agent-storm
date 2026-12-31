import {definePluginServer} from '@agent-storm/core/server';
import {extractErrorMessage, getObjectTypedValues, log} from '@augment-vir/common';
import {hasErrorCode, writeFileAtomically} from 'agent-storm-util';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {checkValidShape, defineShape, intersectShape} from 'object-shape-tester';
import {
    type LinearAccount,
    linearAccountPreferencesShape,
    linearApi,
    type LinearConnection,
    linearPreferencesShape,
    type LinearPriorityIssue,
} from '../linear-api.js';
import {createCachedLoad} from './linear-cache.js';
import {
    createComment,
    createIssue,
    deleteComment,
    markNotificationRead,
    readInbox,
    readIssue,
    readIssueList,
    readPriorityIssues,
    readPullRequestIssue,
    readTeamOptions,
    readViewer,
    readWorkspace,
    searchIssues,
    updateComment,
    updateIssue,
    writeCommentResolved,
    writeIssueSubscription,
} from './linear-queries.js';

/** Holds each workspace's API key, so the config is written owner-only and never sent to a browser. */
const storedAccountShape = intersectShape(
    linearAccountPreferencesShape,
    defineShape({
        /** Linear's organization id. Empty only for a migrated legacy key until first viewer read. */
        id: '',
        apiKey: '',
        organizationName: '',
        userName: '',
    }),
);

type StoredAccount = typeof storedAccountShape.runtimeType;

const storedConfigShape = intersectShape(
    linearPreferencesShape,
    defineShape({
        accounts: [
            storedAccountShape,
        ],
    }),
);

type StoredConfig = typeof storedConfigShape.runtimeType;

/** Previous single-workspace config format, migrated automatically on read. */
const legacyStoredConfigShape = intersectShape(
    linearPreferencesShape,
    defineShape({
        apiKey: '',
        priorityViewIds: [
            '',
        ],
    }),
);

const defaultConfig: Readonly<StoredConfig> = {
    accounts: [],
    isFavoritesOnly: false,
    collapsedSidebarKeys: [],
};

function requireAccountApiKey({
    config,
    accountId,
}: Readonly<{
    config: Readonly<StoredConfig>;
    accountId: string;
}>) {
    const account = accountId
        ? config.accounts.find((entry) => entry.id === accountId)
        : config.accounts[0];
    if (!account?.apiKey) {
        throw new Error('Connect Linear in Settings first.');
    }
    return account.apiKey;
}

async function readOutcome<Data>(read: () => Promise<Data>) {
    try {
        return {
            data: await read(),
        };
    } catch (error) {
        return {
            loadError: extractErrorMessage(error),
        };
    }
}

async function readConfig(path: string): Promise<StoredConfig> {
    try {
        const raw: Partial<Record<string, unknown>> = {
            ...JSON.parse(await readFile(path, 'utf8')),
        };
        /** Defaults fill in fields added after the file was written. */
        if ('accounts' in raw) {
            const contents: unknown = {
                ...defaultConfig,
                ...raw,
                accounts: Array.isArray(raw.accounts)
                    ? raw.accounts.map((entry) => {
                          return {
                              ...storedAccountShape.default,
                              ...entry,
                          };
                      })
                    : raw.accounts,
            };
            if (checkValidShape(contents, storedConfigShape)) {
                return contents;
            }
        } else {
            const legacy: unknown = {
                ...legacyStoredConfigShape.default,
                ...raw,
            };
            if (checkValidShape(legacy, legacyStoredConfigShape)) {
                return {
                    isFavoritesOnly: legacy.isFavoritesOnly,
                    collapsedSidebarKeys: legacy.collapsedSidebarKeys,
                    accounts: legacy.apiKey.trim()
                        ? [
                              {
                                  ...storedAccountShape.default,
                                  apiKey: legacy.apiKey.trim(),
                                  priorityViewIds: legacy.priorityViewIds,
                              },
                          ]
                        : [],
                };
            }
        }
        log.warning(`Ignoring invalid Linear config file '${path}'.`);
    } catch (error) {
        if (!hasErrorCode(error, 'ENOENT')) {
            log.warning(
                `Ignoring unreadable Linear config file '${path}': ${extractErrorMessage(error)}`,
            );
        }
    }
    return defaultConfig;
}

export default definePluginServer({
    api: linearApi,
    start({dataDir}) {
        const configPath = join(dataDir, 'linear-config.json');
        /** Each key's user and workspace, so opening a window doesn't wait on Linear. */
        const viewers = new Map<string, Awaited<ReturnType<typeof readViewer>>>();
        /**
         * Linear's answers, shared by every window, so polling and moving between pages don't spend
         * the key's hourly request limit. Edits forget the answers they make stale.
         */
        const cachedReads = {
            workspace: createCachedLoad({
                /** Shorter than the window's poll interval, so each poll gets a new answer. */
                freshness: {
                    minutes: 4,
                },
                load: readWorkspace,
            }),
            priorityIssues: createCachedLoad({
                /** Shorter than the window's poll interval, so each poll gets a new answer. */
                freshness: {
                    minutes: 4,
                },
                load: readPriorityIssues,
            }),
            teamOptions: createCachedLoad({
                freshness: {
                    minutes: 30,
                },
                load: readTeamOptions,
            }),
            issueList: createCachedLoad({
                freshness: {
                    minutes: 2,
                },
                load: readIssueList,
            }),
            issue: createCachedLoad({
                freshness: {
                    minutes: 1,
                },
                load: readIssue,
            }),
            pullRequestIssue: createCachedLoad({
                freshness: {
                    minutes: 1,
                },
                load: readPullRequestIssue,
            }),
            inbox: createCachedLoad({
                freshness: {
                    minutes: 1,
                },
                load: readInbox,
            }),
            search: createCachedLoad({
                freshness: {
                    minutes: 1,
                },
                load: searchIssues,
            }),
        };

        /** Forgets the answers an issue edit can change. */
        function forgetIssueReads() {
            [
                cachedReads.priorityIssues,
                cachedReads.issueList,
                cachedReads.issue,
                cachedReads.search,
            ].forEach((cachedRead) => {
                cachedRead.clear();
            });
        }

        async function writeConfig(config: Readonly<StoredConfig>) {
            await writeFileAtomically({
                path: configPath,
                contents: JSON.stringify(config, undefined, 4),
                mode: 0o600,
            });
        }

        async function resolveAccounts(config: Readonly<StoredConfig>): Promise<{
            connection: LinearConnection;
            resolvedConfig: StoredConfig;
        }> {
            const resolved = await Promise.all(
                config.accounts.map(async (account, index) => {
                    try {
                        const viewer =
                            viewers.get(account.apiKey) || (await readViewer(account.apiKey));
                        viewers.set(account.apiKey, viewer);
                        const stored: StoredAccount = {
                            ...account,
                            id: viewer.organizationId,
                            organizationName: viewer.organizationName,
                            userName: viewer.userName,
                        };
                        return {
                            stored,
                            hasChanged:
                                stored.id !== account.id ||
                                stored.organizationName !== account.organizationName ||
                                stored.userName !== account.userName,
                            account: {
                                id: stored.id,
                                userName: stored.userName,
                                organizationName: stored.organizationName,
                                priorityViewIds: stored.priorityViewIds,
                                defaultFolderPath: stored.defaultFolderPath,
                                errorMessage: '',
                            } satisfies LinearAccount,
                        };
                    } catch (error) {
                        const fallbackId = account.id || `unverified-${index}`;
                        return {
                            stored: {
                                ...account,
                                id: fallbackId,
                            },
                            hasChanged: false,
                            account: {
                                id: fallbackId,
                                userName: '',
                                organizationName: account.organizationName,
                                priorityViewIds: account.priorityViewIds,
                                defaultFolderPath: account.defaultFolderPath,
                                errorMessage: extractErrorMessage(error),
                            } satisfies LinearAccount,
                        };
                    }
                }),
            );
            const resolvedConfig: StoredConfig = {
                ...config,
                accounts: resolved.map((entry) => {
                    return entry.stored;
                }),
            };
            if (
                resolved.some((entry) => {
                    return entry.hasChanged;
                })
            ) {
                await writeConfig(resolvedConfig);
            }
            return {
                resolvedConfig,
                connection: {
                    isFavoritesOnly: resolvedConfig.isFavoritesOnly,
                    collapsedSidebarKeys: resolvedConfig.collapsedSidebarKeys,
                    accounts: resolved.map((entry) => {
                        return entry.account;
                    }),
                },
            };
        }

        async function readApiKey(accountId: string) {
            const {resolvedConfig} = await resolveAccounts(await readConfig(configPath));
            return requireAccountApiKey({
                config: resolvedConfig,
                accountId,
            });
        }

        return {
            calls: {
                async readConnection() {
                    return (await resolveAccounts(await readConfig(configPath))).connection;
                },
                async addAccount(request) {
                    const apiKey = request.apiKey.trim();
                    if (!apiKey) {
                        throw new Error('Enter a Linear API key.');
                    }
                    /** Throws for a key Linear rejects, so a bad key is never saved. */
                    const viewer = await readViewer(apiKey);
                    viewers.set(apiKey, viewer);
                    const {resolvedConfig} = await resolveAccounts(await readConfig(configPath));
                    const existing = resolvedConfig.accounts.find(
                        (account) => account.id === viewer.organizationId,
                    );
                    const nextAccount: StoredAccount = {
                        id: viewer.organizationId,
                        apiKey,
                        organizationName: viewer.organizationName,
                        userName: viewer.userName,
                        priorityViewIds: existing?.priorityViewIds || [],
                        defaultFolderPath: existing?.defaultFolderPath || '',
                    };
                    const nextConfig: StoredConfig = {
                        ...resolvedConfig,
                        accounts: existing
                            ? resolvedConfig.accounts.map((account) => {
                                  return account.id === viewer.organizationId
                                      ? nextAccount
                                      : account;
                              })
                            : [
                                  ...resolvedConfig.accounts,
                                  nextAccount,
                              ],
                    };
                    await writeConfig(nextConfig);
                    return (await resolveAccounts(nextConfig)).connection;
                },
                async removeAccount(request) {
                    const {resolvedConfig} = await resolveAccounts(await readConfig(configPath));
                    const nextConfig: StoredConfig = {
                        ...resolvedConfig,
                        accounts: resolvedConfig.accounts.filter(
                            (account) => account.id !== request.accountId,
                        ),
                    };
                    await writeConfig(nextConfig);
                    return (await resolveAccounts(nextConfig)).connection;
                },
                async writeAccountPreferences(request) {
                    const {resolvedConfig} = await resolveAccounts(await readConfig(configPath));
                    const nextConfig: StoredConfig = {
                        ...resolvedConfig,
                        accounts: resolvedConfig.accounts.map((account) => {
                            if (account.id !== request.accountId) {
                                return account;
                            }
                            return {
                                ...account,
                                ...(request.priorityViewIds == undefined
                                    ? {}
                                    : {
                                          priorityViewIds: request.priorityViewIds,
                                      }),
                                ...(request.defaultFolderPath == undefined
                                    ? {}
                                    : {
                                          defaultFolderPath: request.defaultFolderPath,
                                      }),
                            };
                        }),
                    };
                    await writeConfig(nextConfig);
                    return (await resolveAccounts(nextConfig)).connection;
                },
                async writePreferences(request) {
                    const {resolvedConfig} = await resolveAccounts(await readConfig(configPath));
                    const nextConfig: StoredConfig = {
                        ...resolvedConfig,
                        ...request,
                    };
                    await writeConfig(nextConfig);
                    return (await resolveAccounts(nextConfig)).connection;
                },
                async readWorkspace(request) {
                    return await cachedReads.workspace.load(await readApiKey(request.accountId));
                },
                async readWorkspaceAndPriority() {
                    const {connection, resolvedConfig} = await resolveAccounts(
                        await readConfig(configPath),
                    );
                    const connectedPairs = resolvedConfig.accounts.flatMap((storedAccount) => {
                        const publicAccount = connection.accounts.find(
                            (account) => account.id === storedAccount.id,
                        );
                        return publicAccount?.userName
                            ? [
                                  storedAccount,
                              ]
                            : [];
                    });
                    if (!connectedPairs.length) {
                        return {
                            connection,
                            workspaces:
                                [] as (typeof linearApi.calls.readWorkspaceAndPriority.responseShape.runtimeType)['workspaces'],
                        };
                    }
                    const [
                        workspaces,
                        priorityOutcomes,
                    ] = await Promise.all([
                        Promise.all(
                            connectedPairs.map(async (account) => {
                                return {
                                    accountId: account.id,
                                    outcome: await readOutcome(() => {
                                        return cachedReads.workspace.load(account.apiKey);
                                    }),
                                };
                            }),
                        ),
                        Promise.all(
                            connectedPairs.map(async (account) => {
                                return await readOutcome(() => {
                                    return cachedReads.priorityIssues.load({
                                        apiKey: account.apiKey,
                                        viewIds: account.priorityViewIds,
                                    });
                                });
                            }),
                        ),
                    ]);
                    const mergedIssues: LinearPriorityIssue[] = [];
                    let priorityLoadError = '';
                    priorityOutcomes.forEach((outcome) => {
                        if ('data' in outcome) {
                            mergedIssues.push(...outcome.data.issues);
                        } else if (!priorityLoadError) {
                            priorityLoadError = outcome.loadError;
                        }
                    });
                    return {
                        connection,
                        workspaces,
                        priority:
                            mergedIssues.length || !priorityLoadError
                                ? {
                                      data: {
                                          issues: mergedIssues,
                                      },
                                  }
                                : {
                                      loadError: priorityLoadError,
                                  },
                    };
                },
                async readIssueList(request) {
                    return await cachedReads.issueList.load({
                        kind: request.kind,
                        id: request.id,
                        apiKey: await readApiKey(request.accountId),
                    });
                },
                async readInbox(request) {
                    return {
                        notifications: await cachedReads.inbox.load(
                            await readApiKey(request.accountId),
                        ),
                    };
                },
                async markNotificationRead(request) {
                    await markNotificationRead({
                        id: request.id,
                        apiKey: await readApiKey(request.accountId),
                    });
                    cachedReads.inbox.clear();
                    cachedReads.workspace.clear();
                    return {};
                },
                clearCache() {
                    getObjectTypedValues(cachedReads).forEach((cachedRead) => {
                        cachedRead.clear();
                    });
                    return {};
                },
                async readTeamOptions(request) {
                    return await cachedReads.teamOptions.load({
                        teamId: request.teamId,
                        apiKey: await readApiKey(request.accountId),
                    });
                },
                async updateIssue(request) {
                    const {accountId, ...issueUpdate} = request;
                    const issue = await updateIssue({
                        ...issueUpdate,
                        apiKey: await readApiKey(accountId),
                    });
                    forgetIssueReads();
                    return {
                        issue,
                    };
                },
                async createIssue(request) {
                    const {accountId, ...issueCreate} = request;
                    const identifier = await createIssue({
                        ...issueCreate,
                        apiKey: await readApiKey(accountId),
                    });
                    forgetIssueReads();
                    return {
                        identifier,
                    };
                },
                async createComment(request) {
                    const {accountId, ...commentCreate} = request;
                    await createComment({
                        ...commentCreate,
                        apiKey: await readApiKey(accountId),
                    });
                    cachedReads.issue.clear();
                    return {};
                },
                async updateComment(request) {
                    const {accountId, ...commentUpdate} = request;
                    await updateComment({
                        ...commentUpdate,
                        apiKey: await readApiKey(accountId),
                    });
                    cachedReads.issue.clear();
                    return {};
                },
                async deleteComment(request) {
                    const {accountId, ...commentDelete} = request;
                    await deleteComment({
                        ...commentDelete,
                        apiKey: await readApiKey(accountId),
                    });
                    cachedReads.issue.clear();
                    return {};
                },
                async writeCommentResolved(request) {
                    const {accountId, ...commentResolved} = request;
                    await writeCommentResolved({
                        ...commentResolved,
                        apiKey: await readApiKey(accountId),
                    });
                    cachedReads.issue.clear();
                    return {};
                },
                async writeIssueSubscription(request) {
                    const {accountId, ...subscription} = request;
                    await writeIssueSubscription({
                        ...subscription,
                        apiKey: await readApiKey(accountId),
                    });
                    cachedReads.issue.clear();
                    return {};
                },
                async readIssue(request) {
                    if (request.accountId) {
                        const issue = await cachedReads.issue.load({
                            apiKey: await readApiKey(request.accountId),
                            identifier: request.identifier,
                        });
                        return {
                            accountId: issue ? request.accountId : '',
                            issue,
                        };
                    }
                    const {resolvedConfig} = await resolveAccounts(await readConfig(configPath));
                    if (!resolvedConfig.accounts.length) {
                        throw new Error('Connect Linear in Settings first.');
                    }
                    for (const account of resolvedConfig.accounts) {
                        if (!account.apiKey) {
                            continue;
                        }
                        try {
                            const issue = await cachedReads.issue.load({
                                apiKey: account.apiKey,
                                identifier: request.identifier,
                            });
                            if (issue) {
                                return {
                                    accountId: account.id,
                                    issue,
                                };
                            }
                        } catch {
                            /** Try the next workspace when one key fails or can't see this id. */
                        }
                    }
                    return {
                        accountId: '',
                        issue: undefined,
                    };
                },
                async readPullRequestIssue(request) {
                    const {resolvedConfig} = await resolveAccounts(await readConfig(configPath));
                    if (!resolvedConfig.accounts.length) {
                        return {
                            accountId: '',
                            identifier: '',
                        };
                    }
                    const matches = await Promise.all(
                        resolvedConfig.accounts.map(async (account) => {
                            if (!account.apiKey) {
                                return undefined;
                            }
                            try {
                                const identifier = await cachedReads.pullRequestIssue.load({
                                    apiKey: account.apiKey,
                                    url: request.url,
                                });
                                return identifier
                                    ? {
                                          accountId: account.id,
                                          identifier,
                                      }
                                    : undefined;
                            } catch {
                                return undefined;
                            }
                        }),
                    );
                    return (
                        matches.find((match) => !!match) || {
                            accountId: '',
                            identifier: '',
                        }
                    );
                },
                async searchIssues(request) {
                    return {
                        issues: await cachedReads.search.load({
                            apiKey: await readApiKey(request.accountId),
                            term: request.term,
                        }),
                    };
                },
            },
        };
    },
});
