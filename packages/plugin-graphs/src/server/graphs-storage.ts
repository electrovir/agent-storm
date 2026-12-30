import {extractErrorMessage, getOrSetFromMap, log, type MaybePromise} from '@augment-vir/common';
import {createSingleFlight, hasErrorCode, writeFileAtomically} from 'agent-storm-util';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {
    checkValidShape,
    defineShape,
    enumShape,
    nullableShape,
    type Shape,
} from 'object-shape-tester';
import {type GraphsDashboard, graphsDashboardShape, GraphsSourceKind} from '../graphs-api.js';

const storedSourceShape = defineShape({
    id: '',
    kind: enumShape(GraphsSourceKind),
    label: '',
    secret: '',
    awsProfile: nullableShape(''),
    region: nullableShape(''),
});

export type StoredSource = typeof storedSourceShape.runtimeType;

const storedSourcesShape = defineShape({
    sources: [
        storedSourceShape,
    ],
});

const storedDashboardsShape = defineShape({
    dashboards: [
        graphsDashboardShape,
    ],
});

/** The Graphs plugin's files in its data folder. */
export function createGraphsStorage(dataDir: string) {
    const paths = {
        /** Holds secrets, so only its owner can read it. */
        sources: join(dataDir, 'sources.json'),
        dashboards: join(dataDir, 'dashboards.json'),
    };
    /** Each file's latest change, so changes to one file land in the order they were made. */
    const changes = new Map<string, Promise<unknown>>();

    /** `problem` is set when the file exists but can't be used. A missing file has neither. */
    async function inspectStored<const SpecificShape extends Shape>({
        path,
        shape,
    }: Readonly<{
        path: string;
        shape: SpecificShape;
    }>) {
        try {
            const contents: unknown = JSON.parse(await readFile(path, 'utf8'));
            if (checkValidShape(contents, shape)) {
                return {
                    contents,
                    problem: undefined,
                };
            }
            return {
                contents: undefined,
                problem: 'invalid',
            };
        } catch (error) {
            return {
                contents: undefined,
                problem: hasErrorCode(error, 'ENOENT') ? undefined : extractErrorMessage(error),
            };
        }
    }

    /** Reads as empty a file that's unusable, which is fine until something writes over it. */
    async function readStored<const SpecificShape extends Shape>(params: {
        path: string;
        shape: SpecificShape;
    }) {
        const {contents, problem} = await inspectStored(params);
        if (problem) {
            log.warning(`Ignoring unusable graphs file '${params.path}': ${problem}`);
        }
        return contents;
    }

    /** Throws instead of reading an unusable file as empty, so a write can't destroy its contents. */
    async function readStoredForWrite<const SpecificShape extends Shape>(params: {
        path: string;
        shape: SpecificShape;
    }) {
        const {contents, problem} = await inspectStored(params);
        if (problem) {
            throw new Error(
                `Refusing to overwrite graphs file '${params.path}' because it is unusable (${problem}). Fix or delete it, then try again.`,
            );
        }
        return contents;
    }

    async function queueFileChange<Result>(path: string, change: () => Promise<Result>) {
        const result = (changes.get(path) || Promise.resolve()).then(change);
        changes.set(
            path,
            result.catch(() => undefined),
        );
        return await result;
    }

    const sourcesParams = {
        path: paths.sources,
        shape: storedSourcesShape,
    };
    const dashboardsParams = {
        path: paths.dashboards,
        shape: storedDashboardsShape,
    };
    const defaultDashboards = [
        {
            id: 'main',
            name: 'Main',
            panels: [],
        },
    ];

    const sourceReads = createSingleFlight(async () => {
        return (await readStored(sourcesParams))?.sources || [];
    });
    const sourceMatchesBySnapshot = new WeakMap<
        ReadonlyArray<StoredSource>,
        Map<string, StoredSource | undefined>
    >();

    const dashboardReads = createSingleFlight(async () => {
        return (await readStored(dashboardsParams))?.dashboards || defaultDashboards;
    });

    return {
        readSources: sourceReads.run.bind(sourceReads),
        async findSource(sourceId: string) {
            const sources = await sourceReads.run();
            const matches = getOrSetFromMap(sourceMatchesBySnapshot, sources, () => new Map());
            return getOrSetFromMap(matches, sourceId, () => {
                return sources.find((source) => source.id === sourceId);
            });
        },
        /** Replaces the saved sources with what `update` makes of them, returning that. */
        async updateSources(
            update: (sources: ReadonlyArray<StoredSource>) => MaybePromise<StoredSource[]>,
        ) {
            return await queueFileChange(paths.sources, async () => {
                const sources = await update(
                    (await readStoredForWrite(sourcesParams))?.sources || [],
                );
                await writeFileAtomically({
                    path: paths.sources,
                    contents: JSON.stringify(
                        {
                            sources,
                        },
                        undefined,
                        4,
                    ),
                    mode: 0o600,
                });
                sourceReads.discard();
                return sources;
            });
        },
        readDashboards: dashboardReads.run.bind(dashboardReads),
        /** Replaces the saved dashboards with what `update` makes of them, returning that. */
        async updateDashboards(
            update: (dashboards: ReadonlyArray<GraphsDashboard>) => MaybePromise<GraphsDashboard[]>,
        ) {
            return await queueFileChange(paths.dashboards, async () => {
                const dashboards = await update(
                    (await readStoredForWrite(dashboardsParams))?.dashboards || defaultDashboards,
                );
                await writeFileAtomically({
                    path: paths.dashboards,
                    contents: JSON.stringify(
                        {
                            dashboards,
                        },
                        undefined,
                        4,
                    ),
                });
                dashboardReads.discard();
                return dashboards;
            });
        },
    };
}
