import {PromiseQueue} from '@augment-vir/common';
import {Observable} from 'element-vir';
import {LocalDbClient} from 'local-db-client';
import {defineShape} from 'object-shape-tester';

export const collapsedRepoPaths = new Observable<ReadonlyArray<string>>({
    defaultValue: [],
});
/** The paths changed before the saved ones loaded, or undefined once they have. */
const pendingCollapseLoad: {changedPaths: ReadonlySet<string> | undefined} = {
    changedPaths: new Set(),
};
const collapseSaveQueue = new PromiseQueue();

const buildLocalDbClient = LocalDbClient.createClient(
    {
        /** The repos the sidebar shows collapsed, by repo path. */
        collapsedRepoPaths: {
            shape: defineShape(['']),
        },
    },
    {
        storeName: 'agent-storm-build',
    },
)
    .catch(() => undefined)
    .then(async (client) => {
        const savedPaths = client?.value.collapsedRepoPaths || [];
        const changedPaths = pendingCollapseLoad.changedPaths;
        pendingCollapseLoad.changedPaths = undefined;
        if (changedPaths?.size) {
            const mergedPaths = [
                ...savedPaths.filter((path) => !changedPaths.has(path)),
                ...collapsedRepoPaths.value,
            ];
            collapsedRepoPaths.setValue(mergedPaths);
            await client?.set.collapsedRepoPaths(mergedPaths).catch(() => undefined);
        } else {
            collapsedRepoPaths.setValue(savedPaths);
        }
        return client;
    });

export async function setRepoCollapsed({
    repoPath,
    isCollapsed,
}: Readonly<{repoPath: string; isCollapsed: boolean}>) {
    const changedPaths = pendingCollapseLoad.changedPaths;
    if (!changedPaths && collapsedRepoPaths.value.includes(repoPath) === isCollapsed) {
        return;
    }
    const otherPaths = collapsedRepoPaths.value.filter((path) => path !== repoPath);
    const paths = isCollapsed
        ? [
              ...otherPaths,
              repoPath,
          ]
        : otherPaths;
    if (changedPaths) {
        pendingCollapseLoad.changedPaths = new Set([
            ...changedPaths,
            repoPath,
        ]);
    }
    const saving = changedPaths
        ? undefined
        : collapseSaveQueue.add(async () => {
              await (await buildLocalDbClient)?.set.collapsedRepoPaths(paths);
          });
    collapsedRepoPaths.setValue(paths);
    await saving;
}
