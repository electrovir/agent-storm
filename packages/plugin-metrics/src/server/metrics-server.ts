import {definePluginServer, type PluginCallHandlers} from '@agent-storm/core/server';
import {assertWrap} from '@augment-vir/assert';
import {createCuid2, extractErrorMessage, log} from '@augment-vir/common';
import {convertDuration} from 'date-vir';
import {
    type AwsApproval,
    ChartAxis,
    type DataPanel,
    metricsApi,
    MetricsPanelKind,
    metricsPluginId,
    MetricsSourceKind,
    metricsSourceKinds,
    type PanelData,
} from '../metrics-api.js';
import {MetricsNotificationName, metricsNotificationTypes} from '../notification-types.js';
import {parseCloudWatchDashboard} from '../util/cloudwatch-dashboard.js';
import {anthropicAdminProvider} from './anthropic-admin.js';
import {readAwsProfiles} from './aws-profiles.js';
import {startAwsSignIn} from './aws-sign-in.js';
import {
    AwsSignInError,
    readCloudWatchPanelData,
    testCloudWatchConnection,
    toCloudWatchAccess,
} from './cloudwatch.js';
import {type KeyUsageProvider} from './key-usage-provider.js';
import {createKeyUsageStore} from './key-usage-store.js';
import {createKeyUsageSync} from './key-usage-sync.js';
import {openMetricsDatabase} from './metrics-database.js';
import {createMetricsStorage, type StoredSource} from './metrics-storage.js';
import {openAiAdminProvider} from './openai-admin.js';

const sourceKindHandlers: Readonly<
    Record<
        MetricsSourceKind,
        Readonly<{
            /** Throws when the source's credentials don't work. */
            testConnection: (source: Readonly<StoredSource>) => Promise<void>;
            keyUsageProvider: KeyUsageProvider | undefined;
        }>
    >
> = {
    [MetricsSourceKind.AnthropicAdmin]: {
        async testConnection(source) {
            await anthropicAdminProvider.readApiKeys({
                secret: source.secret,
                signal: undefined,
            });
        },
        keyUsageProvider: anthropicAdminProvider,
    },
    [MetricsSourceKind.OpenAiAdmin]: {
        async testConnection(source) {
            await openAiAdminProvider.readApiKeys({
                secret: source.secret,
                signal: undefined,
            });
        },
        keyUsageProvider: openAiAdminProvider,
    },
    [MetricsSourceKind.CloudWatch]: {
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
    signedOutProfiles: ReadonlySet<string>,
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
    api: metricsApi,
    async start({emit, dataDir, host}) {
        const prismaClient = await openMetricsDatabase(dataDir);
        const store = createKeyUsageStore(prismaClient);
        const storage = createMetricsStorage(dataDir);

        /** The AWS profiles the user was last told to sign in to again, so each is told once. */
        const signedOutProfiles = new Set<string>();
        /** How to approve each running `aws sso login`, by profile, so a second request reuses it. */
        const awsSignIns = new Map<string, Promise<AwsApproval>>();

        async function readSource(sourceId: string) {
            return assertWrap.isDefined(
                (await storage.readSources()).find((source) => source.id === sourceId),
                `No metrics source has id '${sourceId}'.`,
            );
        }

        async function listSources() {
            const sources = await storage.readSources();
            const syncStates = await store.readSyncStates(sources.map((source) => source.id));
            return sources.map((source) => {
                return toPublicSource(
                    source,
                    syncStates.find((syncState) => syncState.sourceId === source.id),
                    signedOutProfiles,
                );
            });
        }

        /**
         * Runs `read` with `profile`'s credentials, notifying the user when the profile stops
         * working and taking the notification back once it works again.
         */
        async function trackAwsSignIn<Result>({
            profile,
            read,
        }: Readonly<{
            profile: string;
            read: () => Promise<Result>;
        }>) {
            const type = metricsNotificationTypes[MetricsNotificationName.AwsSignIn];
            const paths = [
                metricsPluginId,
            ];
            try {
                const result = await read();
                if (signedOutProfiles.delete(profile)) {
                    emit('sourcesChanged', {});
                    host.rescindNotifications({
                        type,
                        paths,
                    }).catch((error: unknown) => {
                        log.warning(
                            `Taking back the AWS sign-in notification failed: ${extractErrorMessage(error)}`,
                        );
                    });
                }
                return result;
            } catch (error) {
                if (error instanceof AwsSignInError && !signedOutProfiles.has(profile)) {
                    signedOutProfiles.add(profile);
                    emit('sourcesChanged', {});
                    host.notify({
                        type,
                        title: `Sign in to AWS profile '${profile}' again`,
                        body: "Metrics can't read CloudWatch until you sign in again. Use the Sign in button in Metrics.",
                        paths,
                    }).catch((notifyError: unknown) => {
                        log.warning(
                            `Sending the AWS sign-in notification failed: ${extractErrorMessage(notifyError)}`,
                        );
                    });
                }
                throw error;
            }
        }

        /**
         * Checks each CloudWatch source's profile, so an expired one is caught while no panel reads
         * it.
         */
        async function checkAwsSignIns() {
            const sources = (await storage.readSources()).filter(
                (source) => source.kind === MetricsSourceKind.CloudWatch,
            );
            await Promise.all(
                sources.map(async (source) => {
                    try {
                        const access = toCloudWatchAccess({
                            source,
                            region: undefined,
                        });
                        await trackAwsSignIn({
                            profile: access.profile,
                            async read() {
                                await testCloudWatchConnection(access);
                            },
                        });
                    } catch (error) {
                        log.warning(
                            `Checking metrics source '${source.label}' failed: ${extractErrorMessage(error)}`,
                        );
                    }
                }),
            );
        }

        const sync = createKeyUsageSync({
            store,
            async findSyncTarget(sourceId) {
                const source = (await storage.readSources()).find((entry) => entry.id === sourceId);
                const provider = source && sourceKindHandlers[source.kind].keyUsageProvider;
                return source && provider
                    ? {
                          provider,
                          secret: source.secret,
                      }
                    : undefined;
            },
            onChange({hasNewUsage}) {
                emit('sourcesChanged', {});
                if (hasNewUsage) {
                    emit('keyUsageSynced', {});
                }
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
            async [MetricsPanelKind.KeyUsage]({panel, startAt, endAt}) {
                const data = await store.readKeyUsageSeries({
                    keys: panel.keys,
                    measure: panel.measure,
                    startAt,
                    endAt,
                });
                return {
                    ...data,
                    series: data.series.map((series) => {
                        return {
                            ...series,
                            axis: ChartAxis.Left,
                        };
                    }),
                };
            },
            async [MetricsPanelKind.CloudWatch]({panel, startAt, endAt}) {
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

        const calls: PluginCallHandlers<typeof metricsApi> = {
            async readSources() {
                return {
                    sources: await listSources(),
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
                    label: label.trim() || metricsSourceKinds[kind].label,
                    secret: metricsSourceKinds[kind].secretLabel
                        ? assertWrap.isTruthy(
                              secret?.trim() || existing?.secret,
                              `A new source needs its ${metricsSourceKinds[kind].secretLabel}.`,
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
                            await checkAwsSignIns();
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
            async readApiKeys() {
                return {
                    apiKeys: await store.readApiKeys(),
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
