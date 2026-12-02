import {definePluginServer} from '@agent-storm/core/server';
import {extractErrorMessage, log} from '@augment-vir/common';
import {hasErrorCode, writeFileAtomically} from 'agent-storm-util';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {checkValidShape, defineShape} from 'object-shape-tester';
import {type LinearConnection, linearApi} from '../linear-api.js';
import {
    listViews,
    readIssue,
    readPriorityIssues,
    readViewer,
    readViewIssues,
    searchIssues,
} from './linear-queries.js';

/** Holds the API key, so it's written owner-only and never sent to a browser. */
const storedConfigShape = defineShape({
    apiKey: '',
    priorityViewIds: [
        '',
    ],
    isFavoritesOnly: false,
});

type StoredConfig = typeof storedConfigShape.runtimeType;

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

        async function writeConfig(config: Readonly<StoredConfig>) {
            await writeFileAtomically({
                path: configPath,
                contents: JSON.stringify(config, undefined, 4),
                mode: 0o600,
            });
        }

        async function readConnection(config: Readonly<StoredConfig>): Promise<LinearConnection> {
            const disconnected: LinearConnection = {
                priorityViewIds: config.priorityViewIds,
                isFavoritesOnly: config.isFavoritesOnly,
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
            const {apiKey} = await readConfig(configPath);
            if (!apiKey) {
                throw new Error('Connect Linear in Settings first.');
            }
            return apiKey;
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
                        priorityViewIds: request.priorityViewIds,
                        isFavoritesOnly: request.isFavoritesOnly,
                    };
                    await writeConfig(config);
                    return await readConnection(config);
                },
                async listViews() {
                    return {
                        views: await listViews(await readApiKey()),
                    };
                },
                async readViewIssues(request) {
                    return {
                        issues: await readViewIssues({
                            apiKey: await readApiKey(),
                            viewId: request.viewId,
                        }),
                    };
                },
                async readIssue(request) {
                    return {
                        issue: await readIssue({
                            apiKey: await readApiKey(),
                            identifier: request.identifier,
                        }),
                    };
                },
                async searchIssues(request) {
                    return {
                        issues: await searchIssues({
                            apiKey: await readApiKey(),
                            term: request.term,
                        }),
                    };
                },
                async readPriorityIssues() {
                    const config = await readConfig(configPath);
                    return await readPriorityIssues({
                        apiKey: config.apiKey,
                        viewIds: config.priorityViewIds,
                    });
                },
            },
        };
    },
});
