import {definePluginServer} from '@agent-storm/core/server';
import {extractErrorMessage, getObjectTypedValues, log, omitObjectKeys} from '@augment-vir/common';
import {hasErrorCode, writeFileAtomically} from 'agent-storm-util';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {checkValidShape, defineShape, intersectShape} from 'object-shape-tester';
import {type LinearConnection, linearApi, linearPreferencesShape} from '../linear-api.js';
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
    writeIssueSubscription,
} from './linear-queries.js';

/** Holds the API key, so it's written owner-only and never sent to a browser. */
const storedConfigShape = intersectShape(
    linearPreferencesShape,
    defineShape({
        apiKey: '',
    }),
);

type StoredConfig = typeof storedConfigShape.runtimeType;

function requireApiKey(apiKey: string) {
    if (!apiKey) {
        throw new Error('Connect Linear in Settings first.');
    }
    return apiKey;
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
        const contents: unknown = JSON.parse(await readFile(path, 'utf8'));
        if (checkValidShape(contents, storedConfigShape)) {
            return contents;
        }
        log.warning(`Ignoring invalid Linear config file '${path}'.`);
    } catch (error) {
        if (!hasErrorCode(error, 'ENOENT')) {
            log.warning(
                `Ignoring unreadable Linear config file '${path}': ${extractErrorMessage(error)}`,
            );
        }
    }
    return {
        apiKey: '',
        priorityViewIds: [],
        isFavoritesOnly: false,
    };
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

        async function readConnection(config: Readonly<StoredConfig>): Promise<LinearConnection> {
            const disconnected: LinearConnection = {
                ...omitObjectKeys(config, [
                    'apiKey',
                ]),
                hasApiKey: !!config.apiKey,
                userName: '',
                organizationName: '',
                errorMessage: '',
            };
            if (!config.apiKey) {
                return disconnected;
            }
            try {
                const viewer = viewers.get(config.apiKey) || (await readViewer(config.apiKey));
                viewers.set(config.apiKey, viewer);
                return {
                    ...disconnected,
                    ...viewer,
                };
            } catch (error) {
                return {
                    ...disconnected,
                    errorMessage: extractErrorMessage(error),
                };
            }
        }

        async function readApiKey() {
            return requireApiKey((await readConfig(configPath)).apiKey);
        }

        return {
            calls: {
                async readConnection() {
                    return await readConnection(await readConfig(configPath));
                },
                async writeApiKey(request) {
                    const apiKey = request.apiKey.trim();
                    if (apiKey) {
                        /** Throws for a key Linear rejects, so a bad key is never saved. */
                        viewers.set(apiKey, await readViewer(apiKey));
                    }
                    const config = {
                        ...(await readConfig(configPath)),
                        apiKey,
                    };
                    await writeConfig(config);
                    return await readConnection(config);
                },
                async writePreferences(request) {
                    const config = {
                        ...(await readConfig(configPath)),
                        ...request,
                    };
                    await writeConfig(config);
                    return await readConnection(config);
                },
                async readWorkspace() {
                    return await cachedReads.workspace.load(await readApiKey());
                },
                async readWorkspaceAndPriority() {
                    const config = await readConfig(configPath);
                    const connection = await readConnection(config);
                    if (!connection.userName) {
                        return {
                            connection,
                        };
                    }
                    const [
                        workspace,
                        priority,
                    ] = await Promise.all([
                        readOutcome(() => cachedReads.workspace.load(config.apiKey)),
                        readOutcome(() => {
                            return cachedReads.priorityIssues.load({
                                apiKey: config.apiKey,
                                viewIds: config.priorityViewIds,
                            });
                        }),
                    ]);
                    return {
                        connection,
                        workspace,
                        priority,
                    };
                },
                async readIssueList(request) {
                    return await cachedReads.issueList.load({
                        ...request,
                        apiKey: await readApiKey(),
                    });
                },
                async readInbox() {
                    return {
                        notifications: await cachedReads.inbox.load(await readApiKey()),
                    };
                },
                async markNotificationRead(request) {
                    await markNotificationRead({
                        ...request,
                        apiKey: await readApiKey(),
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
                        ...request,
                        apiKey: await readApiKey(),
                    });
                },
                async updateIssue(request) {
                    const issue = await updateIssue({
                        ...request,
                        apiKey: await readApiKey(),
                    });
                    forgetIssueReads();
                    return {
                        issue,
                    };
                },
                async createIssue(request) {
                    const identifier = await createIssue({
                        ...request,
                        apiKey: await readApiKey(),
                    });
                    forgetIssueReads();
                    return {
                        identifier,
                    };
                },
                async createComment(request) {
                    await createComment({
                        ...request,
                        apiKey: await readApiKey(),
                    });
                    cachedReads.issue.clear();
                    return {};
                },
                async updateComment(request) {
                    await updateComment({
                        ...request,
                        apiKey: await readApiKey(),
                    });
                    cachedReads.issue.clear();
                    return {};
                },
                async deleteComment(request) {
                    await deleteComment({
                        ...request,
                        apiKey: await readApiKey(),
                    });
                    cachedReads.issue.clear();
                    return {};
                },
                async writeIssueSubscription(request) {
                    await writeIssueSubscription({
                        ...request,
                        apiKey: await readApiKey(),
                    });
                    cachedReads.issue.clear();
                    return {};
                },
                async readIssue(request) {
                    return {
                        issue: await cachedReads.issue.load({
                            apiKey: await readApiKey(),
                            identifier: request.identifier,
                        }),
                    };
                },
                async readPullRequestIssue(request) {
                    return {
                        identifier: await cachedReads.pullRequestIssue.load({
                            apiKey: await readApiKey(),
                            url: request.url,
                        }),
                    };
                },
                async searchIssues(request) {
                    return {
                        issues: await cachedReads.search.load({
                            apiKey: await readApiKey(),
                            term: request.term,
                        }),
                    };
                },
            },
        };
    },
});
