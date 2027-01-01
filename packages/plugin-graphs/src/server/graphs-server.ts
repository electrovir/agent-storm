import {definePluginServer, type PluginCallHandlers} from '@agent-storm/core/server';
import {assertWrap} from '@augment-vir/assert';
import {createCuid2, extractErrorMessage, log} from '@augment-vir/common';
import {convertDuration} from 'date-vir';
import {
    type AwsApproval,
    type DataPanel,
    graphsApi,
    GraphsPanelKind,
    graphsPluginId,
    GraphsSourceKind,
    graphsSourceKinds,
    type PanelData,
} from '../graphs-api.js';
import {GraphsNotificationName, graphsNotificationTypes} from '../notification-types.js';
import {parseCloudWatchDashboard} from '../util/cloudwatch-dashboard.js';
import {anthropicAdminProvider} from './anthropic-admin.js';
import {
    type AwsCredentialCheck,
    isAwsCredentialRetryPaused,
    readAwsCredentialRevision,
    readAwsProfiles,
} from './aws-profiles.js';
import {startAwsSignIn} from './aws-sign-in.js';
import {
    AwsCredentialTimeoutError,
    AwsSignInError,
    readCloudWatchPanelData,
    testCloudWatchConnection,
    toCloudWatchAccess,
} from './cloudwatch.js';
import {openGraphsDatabase} from './graphs-database.js';
import {createGraphsStorage, type StoredSource} from './graphs-storage.js';
import {type KeyUsageProvider} from './key-usage-provider.js';
import {createKeyUsageStore} from './key-usage-store.js';
import {createKeyUsageSync} from './key-usage-sync.js';
import {openAiAdminProvider} from './openai-admin.js';

const sourceKindHandlers: Readonly<
    Record<
        GraphsSourceKind,
        Readonly<{
            /** Throws when the source's credentials don't work. */
            testConnection: (source: Readonly<StoredSource>) => Promise<void>;
            keyUsageProvider: KeyUsageProvider | undefined;
        }>
    >
> = {
    [GraphsSourceKind.AnthropicAdmin]: {
        async testConnection(source) {
            await anthropicAdminProvider.readApiKeys({
                secret: source.secret,
                signal: undefined,
            });
        },
        keyUsageProvider: anthropicAdminProvider,
    },
    [GraphsSourceKind.OpenAiAdmin]: {
        async testConnection(source) {
            await openAiAdminProvider.readApiKeys({
                secret: source.secret,
                signal: undefined,
            });
        },
        keyUsageProvider: openAiAdminProvider,
    },
    [GraphsSourceKind.CloudWatch]: {
        async testConnection(source) {
            await testCloudWatchConnection(
                toCloudWatchAccess({
                    source,
                    region: undefined,
                }),
            );
        },
        keyUsageProvider: undefined,
    },
};

/** Everything about a source the browser may see, which leaves out its secret. */
function toPublicSource(
    source: Readonly<StoredSource>,
    syncState:
        | Readonly<{
              syncedAt: number | null;
              dataRefreshedAt: number | null;
              problem: string | null;
          }>
        | undefined,
    signedOutProfiles: ReadonlyMap<string, AwsCredentialCheck | undefined>,
) {
    return {
        id: source.id,
        kind: source.kind,
        label: source.label,
        secretHint: source.secret.slice(-4),
        awsProfile: source.awsProfile,
        region: source.region,
        syncedAt: syncState?.syncedAt,
        dataRefreshedAt: syncState?.dataRefreshedAt,
        problem: syncState?.problem,
        isSignedOut: !!source.awsProfile && signedOutProfiles.has(source.awsProfile),
    };
}

type PanelReader<Panel extends DataPanel> = (
    params: Readonly<{
        panel: Readonly<Panel>;
        startAt: number;
        endAt: number;
    }>,
) => Promise<PanelData>;

export default definePluginServer({
    api: graphsApi,
    async start({emit, dataDir, host}) {
        const prismaClient = await openGraphsDatabase(dataDir);
        const store = createKeyUsageStore(prismaClient);
        const storage = createGraphsStorage(dataDir);

        /** Signed-out profiles, with the last background check if it found an expired SSO session. */
        const signedOutProfiles = new Map<string, AwsCredentialCheck | undefined>();
        const timedOutCredentialChecks = new Map<string, AwsCredentialCheck>();
        /** How to approve each running `aws sso login`, by profile, so a second request reuses it. */
        const awsSignIns = new Map<string, Promise<AwsApproval>>();
        const awsSignInNotification = {
            type: graphsNotificationTypes[GraphsNotificationName.AwsSignIn],
            paths: [
                graphsPluginId,
            ],
        };

        async function readSource(sourceId: string) {
            return assertWrap.isDefined(
                await storage.findSource(sourceId),
                `No source has id '${sourceId}'.`,
            );
        }

        async function listSources() {
            const sources = await storage.readSources();
            const syncStates = await store.readSyncStates(sources.map((source) => source.id));
            return sources.map((source) => {
                return toPublicSource(
                    source,
                    syncStates.bySource.get(source.id),
                    signedOutProfiles,
                );
            });
        }

        function markAwsProfileSignedIn(profile: string) {
            if (!signedOutProfiles.delete(profile)) {
                return false;
            }
            host.rescindNotifications(awsSignInNotification).catch((error: unknown) => {
                log.warning(
                    `Taking back the AWS sign-in notification failed: ${extractErrorMessage(error)}`,
                );
            });
            return true;
        }

        /**
         * Runs `read` with `profile`'s credentials, notifying the user when the profile stops
         * working and taking the notification back once it works again.
         */
        async function trackAwsSignIn<Result>({
            profile,
            read,
            backgroundCheck,
        }: Readonly<{
            profile: string;
            read: () => Promise<Result>;
            backgroundCheck?: AwsCredentialCheck | undefined;
        }>) {
            try {
                const result = await read();
                if (markAwsProfileSignedIn(profile)) {
                    emit('sourcesChanged', {});
                }
                return result;
            } catch (error) {
                if (error instanceof AwsSignInError) {
                    const wasSignedOut = signedOutProfiles.has(profile);
                    signedOutProfiles.set(
                        profile,
                        error.isExpiredSsoSession
                            ? backgroundCheck || signedOutProfiles.get(profile)
                            : undefined,
                    );
                    if (!wasSignedOut) {
                        emit('sourcesChanged', {});
                        host.notify({
                            ...awsSignInNotification,
                            title: `Sign in to AWS profile '${profile}' again`,
                            body: "Graphs can't read CloudWatch until you sign in again. Use the Sign in button in Graphs.",
                        }).catch((notifyError: unknown) => {
                            log.warning(
                                `Sending the AWS sign-in notification failed: ${extractErrorMessage(notifyError)}`,
                            );
                        });
                    }
                }
                throw error;
            }
        }

        /** Checks for expired CloudWatch credentials even when no panel reads the connection. */
        async function checkAwsSignIns(forceProfile?: string) {
            const sources = (await storage.readSources()).filter(
                (source) => source.kind === GraphsSourceKind.CloudWatch,
            );
            if (!sources.length) {
                timedOutCredentialChecks.clear();
                return;
            }
            const backgroundCheck = {
                checkedAt: Date.now(),
                credentialRevision:
                    timedOutCredentialChecks.size ||
                    sources.some(({awsProfile}) => awsProfile && signedOutProfiles.get(awsProfile))
                        ? await readAwsCredentialRevision()
                        : undefined,
            };
            const checkedConnections = new Set<string>();
            await Promise.all(
                sources.map(async (source) => {
                    const connection = JSON.stringify([
                        source.awsProfile,
                        source.region,
                    ]);
                    if (checkedConnections.has(connection)) {
                        return;
                    }
                    checkedConnections.add(connection);
                    const wasSignedOut =
                        !!source.awsProfile && signedOutProfiles.has(source.awsProfile);
                    try {
                        const access = toCloudWatchAccess({
                            source,
                            region: undefined,
                        });
                        if (
                            access.profile !== forceProfile &&
                            [
                                signedOutProfiles.get(access.profile),
                                timedOutCredentialChecks.get(connection),
                            ].some((lastCheck) => {
                                return isAwsCredentialRetryPaused({
                                    lastCheck,
                                    currentCheck: backgroundCheck,
                                });
                            })
                        ) {
                            return;
                        }
                        await trackAwsSignIn({
                            profile: access.profile,
                            backgroundCheck,
                            async read() {
                                await testCloudWatchConnection(access);
                            },
                        });
                        timedOutCredentialChecks.delete(connection);
                    } catch (error) {
                        if (error instanceof AwsCredentialTimeoutError) {
                            timedOutCredentialChecks.set(connection, backgroundCheck);
                        } else {
                            timedOutCredentialChecks.delete(connection);
                        }
                        if (
                            wasSignedOut &&
                            error instanceof AwsSignInError &&
                            error.isExpiredSsoSession
                        ) {
                            return;
                        }
                        log.warning(
                            `Checking Graphs source '${source.label}' failed: ${extractErrorMessage(error)}`,
                        );
                    }
                }),
            );
            timedOutCredentialChecks.forEach((_lastCheck, connection) => {
                if (!checkedConnections.has(connection)) {
                    timedOutCredentialChecks.delete(connection);
                }
            });
        }

        const sync = createKeyUsageSync({
            store,
            async findSyncTarget(sourceId) {
                const source = await storage.findSource(sourceId);
                const provider = source && sourceKindHandlers[source.kind].keyUsageProvider;
                return source && provider
                    ? {
                          provider,
                          secret: source.secret,
                      }
                    : undefined;
            },
            onSourcesChanged() {
                emit('sourcesChanged', {});
            },
            onUsageSynced(backfillEndAt) {
                emit('keyUsageSynced', {
                    ...(backfillEndAt != undefined && {
                        backfillEndAt,
                    }),
                });
            },
        });

        async function syncAllSources() {
            (await storage.readSources())
                .filter((source) => sourceKindHandlers[source.kind].keyUsageProvider)
                .forEach((source) => sync.startSync(source.id));
        }

        const panelReaders: Readonly<{
            [Kind in DataPanel['kind']]: PanelReader<
                Extract<
                    DataPanel,
                    {
                        kind: Kind;
                    }
                >
            >;
        }> = {
            [GraphsPanelKind.KeyUsage]({panel, startAt, endAt}) {
                return store.readKeyUsageSeries({
                    keys: panel.keys,
                    measure: panel.measure,
                    startAt,
                    endAt,
                });
            },
            async [GraphsPanelKind.CloudWatch]({panel, startAt, endAt}) {
                const access = toCloudWatchAccess({
                    source: await readSource(panel.sourceId),
                    region: panel.region,
                });
                return await trackAwsSignIn({
                    profile: access.profile,
                    async read() {
                        return await readCloudWatchPanelData({
                            access,
                            queries: panel.queries,
                            isPeriodWholeRange: panel.isPeriodWholeRange,
                            startAt,
                            endAt,
                        });
                    },
                });
            },
        };

        function refreshInBackground() {
            void syncAllSources();
            void checkAwsSignIns();
        }

        const syncInterval = setInterval(
            refreshInBackground,
            convertDuration(
                {
                    minutes: 15,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds,
        );
        refreshInBackground();

        const calls: PluginCallHandlers<typeof graphsApi> = {
            async readSourcesAndApiKeys() {
                const [
                    sources,
                    apiKeys,
                ] = await Promise.all([
                    listSources(),
                    store.readApiKeys(),
                ]);
                return {
                    sources,
                    apiKeys,
                };
            },
            async saveSource({id, kind, label, secret, awsProfile, region}) {
                const existing = id ? await readSource(id) : undefined;
                if (existing && existing.kind !== kind) {
                    throw new Error(`Source '${existing.label}' can't change what kind it is.`);
                }
                const source: StoredSource = {
                    id: existing?.id || createCuid2(),
                    kind,
                    label: label.trim() || graphsSourceKinds[kind].label,
                    secret: graphsSourceKinds[kind].secretLabel
                        ? assertWrap.isTruthy(
                              secret?.trim() || existing?.secret,
                              `A new source needs its ${graphsSourceKinds[kind].secretLabel}.`,
                          )
                        : '',
                    awsProfile: awsProfile?.trim() || undefined,
                    region: region?.trim() || undefined,
                };
                await sourceKindHandlers[kind].testConnection(source);
                await storage.updateSources((sources) => {
                    return existing
                        ? sources.map((entry) => (entry.id === source.id ? source : entry))
                        : [
                              ...sources,
                              source,
                          ];
                });
                if (source.kind === GraphsSourceKind.CloudWatch && source.awsProfile) {
                    markAwsProfileSignedIn(source.awsProfile);
                }
                emit('sourcesChanged', {});
                if (sourceKindHandlers[kind].keyUsageProvider) {
                    /** A sync in progress would keep using the old secret. */
                    await sync.cancelSync(source.id);
                    sync.startSync(source.id);
                }
                return {
                    source: toPublicSource(
                        source,
                        await store.readSyncState(source.id),
                        signedOutProfiles,
                    ),
                };
            },
            async removeSource({sourceId}) {
                await storage.updateSources((sources) => {
                    return sources.filter((source) => source.id !== sourceId);
                });
                await sync.cancelSync(sourceId);
                await store.deleteSource(sourceId);
                emit('sourcesChanged', {});
                emit('keyUsageSynced', {});
                return {};
            },
            async startAwsSignIn({sourceId}) {
                const {profile} = toCloudWatchAccess({
                    source: await readSource(sourceId),
                    region: undefined,
                });
                const approval =
                    awsSignIns.get(profile) ||
                    startAwsSignIn({
                        profile,
                        async onExit() {
                            awsSignIns.delete(profile);
                            await checkAwsSignIns(profile);
                            emit('awsSignInEnded', {});
                        },
                    });
                awsSignIns.set(profile, approval);
                return await approval;
            },
            async syncSource({sourceId}) {
                const source = await readSource(sourceId);
                if (!sourceKindHandlers[source.kind].keyUsageProvider) {
                    throw new Error(`Source '${source.label}' has nothing to sync.`);
                }
                await sync.startSync(sourceId).recent;
                return {
                    source: toPublicSource(
                        source,
                        await store.readSyncState(sourceId),
                        signedOutProfiles,
                    ),
                };
            },
            async readAwsProfiles() {
                return {
                    awsProfiles: await readAwsProfiles(),
                };
            },
            async readDashboards() {
                return {
                    dashboards: await storage.readDashboards(),
                };
            },
            async saveDashboards({dashboards}) {
                const saved = await storage.updateDashboards(() => dashboards);
                emit('dashboardsChanged', {});
                return {
                    dashboards: saved,
                };
            },
            async readPanelData({panel, startAt, endAt}) {
                return await (
                    panelReaders[panel.kind] satisfies PanelReader<any> as PanelReader<DataPanel>
                )({
                    panel,
                    startAt,
                    endAt,
                });
            },
            async importCloudWatchDashboard({sourceId, name, json}) {
                const imported = parseCloudWatchDashboard({
                    json,
                    name: name || undefined,
                    sourceId,
                    sourceRegion: toCloudWatchAccess({
                        source: await readSource(sourceId),
                        region: undefined,
                    }).region,
                });
                await storage.updateDashboards((dashboards) => {
                    return [
                        ...dashboards,
                        imported.dashboard,
                    ];
                });
                emit('dashboardsChanged', {});
                return imported;
            },
        };

        return {
            calls,
            async stop() {
                clearInterval(syncInterval);
                await sync.stop();
                await prismaClient.$disconnect();
            },
        };
    },
});
