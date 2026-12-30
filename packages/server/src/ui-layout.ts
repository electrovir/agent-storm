import {
    sharedTabLayoutShape,
    tabSelectionShape,
    toPaneGroupKey,
    type PublicUser,
    type SharedTabLayout,
    type TabSelection,
    type UiLayout,
} from '@agent-storm/common';
import {type PaneGroupState} from '@agent-storm/core/server';
import {
    awaitedFilter,
    omitObjectKeys,
    PromiseQueue,
    removeDuplicates,
    typedObjectFromEntries,
    wrapInTry,
    type PartialWithUndefined,
} from '@augment-vir/common';
import {hasErrorCode, readFileOrUndefined, writeFileAtomically} from 'agent-storm-util';
import {createHash} from 'node:crypto';
import {mkdir, readdir, rename, rm, stat} from 'node:fs/promises';
import {basename, dirname, join} from 'node:path';
import {defineShape, optionalShape, parseJsonWithShape, recordShape} from 'object-shape-tester';
import {getUiLayoutPaths, uiLayoutsDir} from './file-paths.js';

const appLayoutShape = defineShape({
    mainTabOrder: [''],
    enabledActivities: optionalShape(
        recordShape({
            keys: '',
            values: false,
        }),
        {
            alsoUndefined: true,
        },
    ),
    rememberedSelections: optionalShape(
        recordShape({
            keys: '',
            values: '',
        }),
        {
            alsoUndefined: true,
        },
    ),
    hiddenPullRequests: optionalShape([''], {
        alsoUndefined: true,
    }),
});

const folderStateShape = defineShape({
    /**
     * The directory name is only a readable, collision-free key, so the path is kept here. Missing
     * for a page's pane group, which has only a scope.
     */
    folder: optionalShape('', {
        alsoUndefined: true,
    }),
    /** Missing for the folder's own pane group. See {@link toPaneGroupKey}. */
    scope: optionalShape('', {
        alsoUndefined: true,
    }),
    tabLayout: sharedTabLayoutShape,
    /** The latest selection from any window. */
    tabSelection: optionalShape(tabSelectionShape, {
        alsoUndefined: true,
    }),
});

const folderStateFileName = 'state.json';

/**
 * Bumped on every change. Starts from the clock so a restarted server never reports a revision a
 * window already loaded.
 */
const revision = {
    value: Date.now(),
};

export function readUiLayoutRevision() {
    return revision.value;
}

/** A pane group's UI state lives in its own directory, so deleting it deletes just that. */
function toFolderStateDir({
    statesDir,
    folder,
    scope,
}: Readonly<{
    /** The account's `folderStatesDir` from {@link getUiLayoutPaths}. */
    statesDir: string;
    folder?: string | undefined;
    scope?: string | undefined;
}>) {
    const hash = createHash('sha256')
        .update(
            toPaneGroupKey({
                folder,
                scope,
            }),
        )
        .digest('hex')
        .slice(0, 12);
    return join(statesDir, `${basename(folder || scope || '')}-${hash}`);
}

async function doesPathExist(path: string) {
    return !!(await stat(path).catch(() => undefined));
}

/** A malformed state file reads as missing rather than being replaced, so it can be inspected. */
async function readFolderState(stateDir: string) {
    const contents = await readFileOrUndefined(join(stateDir, folderStateFileName));
    return contents == undefined
        ? undefined
        : wrapInTry(() => parseJsonWithShape(contents, folderStateShape), {
              fallbackValue: undefined,
          });
}

async function writeFolderState({
    statesDir,
    state,
}: Readonly<{
    statesDir: string;
    state: Readonly<typeof folderStateShape.runtimeType>;
}>) {
    await writeFileAtomically({
        path: join(
            toFolderStateDir({
                ...state,
                statesDir,
            }),
            folderStateFileName,
        ),
        contents: JSON.stringify(state, undefined, 4),
    });
}

async function readFolderStates(statesDir: string) {
    const dirNames = await readdir(statesDir).catch((): string[] => []);
    const states = await Promise.all(
        dirNames.map((dirName) => readFolderState(join(statesDir, dirName))),
    );
    return states.filter((state) => state != undefined);
}

/** Every account with a layout, and undefined for the one kept from before accounts existed. */
export async function listUiLayoutOwners() {
    const userIds = await readdir(uiLayoutsDir).catch((): string[] => []);
    return [
        undefined,
        ...userIds.map((userId) => userId satisfies string as PublicUser['id']),
    ];
}

/** For changes that follow a folder rather than an account. */
async function listFolderStatesDirs() {
    return (await listUiLayoutOwners()).map((userId) => getUiLayoutPaths(userId).folderStatesDir);
}

/** Undefined `userId` reads the layout kept from before accounts existed. */
export async function readAppLayout(userId: PublicUser['id'] | undefined) {
    const contents = await readFileOrUndefined(getUiLayoutPaths(userId).appLayoutPath);
    const appLayout =
        contents == undefined ? undefined : parseJsonWithShape(contents, appLayoutShape);
    return {
        mainTabOrder: appLayout?.mainTabOrder || [],
        enabledActivities: appLayout?.enabledActivities || {},
        rememberedSelections: appLayout?.rememberedSelections || {},
        hiddenPullRequests: appLayout?.hiddenPullRequests || [],
    };
}

/** Every change runs inside the queue, so concurrent saves can't drop each other. */
const uiLayoutWriteQueue = new PromiseQueue();

/**
 * Concurrent loads share each account's in-flight read. Clearing the shared reads when a write
 * starts limits revision stamps to snapshots read between writes.
 */
const pendingUiLayoutReads = new Map<PublicUser['id'], Promise<UiLayout>>();
const layoutReadRevisions = new WeakMap<UiLayout, number>();

/** An account's layout. A missing app layout file is the default layout. A malformed one throws. */
export async function loadUiLayout(userId: PublicUser['id']): Promise<UiLayout> {
    const pending = pendingUiLayoutReads.get(userId);
    if (uiLayoutWriteQueue.size) {
        return await readUiLayout(userId);
    } else if (pending) {
        return await pending;
    }
    const readRevision = revision.value;
    const reading = readUiLayout(userId);
    pendingUiLayoutReads.set(userId, reading);
    try {
        const layout = await reading;
        if (pendingUiLayoutReads.get(userId) === reading) {
            layoutReadRevisions.set(layout, readRevision);
        }
        return layout;
    } finally {
        if (pendingUiLayoutReads.get(userId) === reading) {
            pendingUiLayoutReads.delete(userId);
        }
    }
}

async function readUiLayout(userId: PublicUser['id']) {
    const [
        appLayout,
        folderStates,
    ] = await Promise.all([
        readAppLayout(userId),
        readFolderStates(getUiLayoutPaths(userId).folderStatesDir),
    ]);
    const layoutEntries: [
        string,
        SharedTabLayout,
    ][] = [];
    const selectionEntries: [
        string,
        TabSelection,
    ][] = [];
    folderStates.forEach(({folder, scope, tabLayout, tabSelection}) => {
        const key = toPaneGroupKey({
            folder,
            scope,
        });
        layoutEntries.push([
            key,
            tabLayout,
        ]);
        if (tabSelection) {
            selectionEntries.push([
                key,
                tabSelection,
            ]);
        }
    });
    return {
        tabLayouts: typedObjectFromEntries(layoutEntries),
        tabSelections: typedObjectFromEntries(selectionEntries),
        ...appLayout,
    };
}

/**
 * Runs `change` after the queued writes before it. Returning `false` from `change` means it wrote
 * nothing, so the layout revision is not bumped.
 */
async function changeUiLayout(change: () => Promise<void | false>) {
    await uiLayoutWriteQueue.add(async () => {
        pendingUiLayoutReads.clear();
        if ((await change()) !== false) {
            revision.value++;
        }
    });
}

/** Saves whichever of `layout` and `selection` is given, keeping the other as stored. */
export async function saveTabLayout({
    userId,
    folder,
    scope,
    layout,
    selection,
}: Readonly<
    PartialWithUndefined<{
        folder: string;
        scope: string;
        layout: Readonly<SharedTabLayout>;
        selection: Readonly<TabSelection>;
    }> & {
        userId: PublicUser['id'];
    }
>) {
    await changeUiLayout(async () => {
        /** A window that hasn't seen the folder's deletion yet mustn't bring its state back. */
        if (folder ? !(await doesPathExist(folder)) : !scope) {
            return;
        }
        const statesDir = getUiLayoutPaths(userId).folderStatesDir;
        const existing = await readFolderState(
            toFolderStateDir({
                statesDir,
                folder,
                scope,
            }),
        );
        const tabLayout = layout || existing?.tabLayout;
        /** A selection means nothing without the layout it selects in. */
        if (!tabLayout) {
            return;
        }
        await writeFolderState({
            statesDir,
            state: {
                folder,
                scope: scope || undefined,
                tabLayout,
                tabSelection: selection || existing?.tabSelection,
            },
        });
    });
    const savedLayout = await loadUiLayout(userId);
    const uiLayoutRevision = layoutReadRevisions.get(savedLayout);
    return {
        ...savedLayout,
        ...(uiLayoutRevision != undefined && {
            uiLayoutRevision,
        }),
    };
}

/**
 * Rewrites an account's app layout file with `change`'s fields replacing the stored ones. Undefined
 * `userId` changes the layout kept from before accounts existed.
 */
export async function changeAppLayout(
    userId: PublicUser['id'] | undefined,
    change: (
        existing: Readonly<Awaited<ReturnType<typeof readAppLayout>>>,
    ) => Partial<typeof appLayoutShape.runtimeType>,
) {
    await changeUiLayout(async () => {
        const existing = await readAppLayout(userId);
        await writeFileAtomically({
            path: getUiLayoutPaths(userId).appLayoutPath,
            contents: JSON.stringify(
                {
                    ...existing,
                    ...change(existing),
                } satisfies typeof appLayoutShape.runtimeType,
                undefined,
                4,
            ),
        });
    });
}

/** Saves whichever of `order` and `enabledActivities` is given, keeping the other as stored. */
export async function saveActivityBar({
    userId,
    order,
    enabledActivities,
}: Readonly<
    PartialWithUndefined<{
        order: ReadonlyArray<string>;
        enabledActivities: Readonly<Record<string, boolean>>;
    }> & {
        userId: PublicUser['id'];
    }
>) {
    await changeAppLayout(userId, (existing) => {
        return {
            mainTabOrder: [
                ...(order || existing.mainTabOrder),
            ],
            enabledActivities: {
                ...(enabledActivities || existing.enabledActivities),
            },
        };
    });
    return await loadUiLayout(userId);
}

/** An empty `value` removes `key`'s entry. */
export async function saveRememberedSelection({
    userId,
    key,
    value,
}: Readonly<{
    userId: PublicUser['id'];
    key: string;
    value: string;
}>) {
    await changeAppLayout(userId, (existing) => {
        return {
            rememberedSelections: value
                ? {
                      ...existing.rememberedSelections,
                      [key]: value,
                  }
                : omitObjectKeys(existing.rememberedSelections, [
                      key,
                  ]),
        };
    });
    return await loadUiLayout(userId);
}

export async function saveHiddenPullRequest({
    userId,
    key,
    isHidden,
}: Readonly<{
    userId: PublicUser['id'];
    key: string;
    isHidden: boolean;
}>) {
    await changeAppLayout(userId, ({hiddenPullRequests}) => {
        return {
            hiddenPullRequests: isHidden
                ? removeDuplicates([
                      ...hiddenPullRequests,
                      key,
                  ])
                : hiddenPullRequests.filter((hiddenKey) => hiddenKey !== key),
        };
    });
    return await loadUiLayout(userId);
}

/**
 * Deletes, in every account's layout, the state of the folder's own pane group and of every scoped
 * one in it.
 */
export async function deleteFolderState(folder: string) {
    await changeUiLayout(async () => {
        await Promise.all(
            (await listFolderStatesDirs()).map(async (statesDir) => {
                await Promise.all(
                    listFolderStateDirsToRemove({
                        statesDir,
                        states: await readFolderStates(statesDir),
                        folders: new Set([folder]),
                    }).map(async (dir) => {
                        await rm(dir, {
                            recursive: true,
                            force: true,
                        });
                    }),
                );
            }),
        );
    });
}

/** The folders' own state directories in `statesDir`, plus those of every scoped group in them. */
function listFolderStateDirsToRemove({
    statesDir,
    states,
    folders,
}: Readonly<{
    statesDir: string;
    states: ReadonlyArray<Readonly<PartialWithUndefined<{folder: string; scope: string}>>>;
    folders: ReadonlySet<string>;
}>) {
    return removeDuplicates([
        ...Array.from(folders, (folder) => {
            return toFolderStateDir({
                statesDir,
                folder,
            });
        }),
        ...states.flatMap(({folder, scope}) => {
            return folder && scope && folders.has(folder)
                ? [
                      toFolderStateDir({
                          statesDir,
                          folder,
                          scope,
                      }),
                  ]
                : [];
        }),
    ]);
}

/** Deletes the state of folders that are gone, such as ones deleted while the server was down. */
export async function pruneFolderStates() {
    const failures: unknown[] = [];
    await changeUiLayout(async () => {
        const snapshots = await Promise.all(
            (await listFolderStatesDirs()).map(async (statesDir) => {
                return {
                    statesDir,
                    states: await readFolderStates(statesDir),
                };
            }),
        );
        const folders = removeDuplicates(
            snapshots.flatMap(({states}) => states.map(({folder}) => folder)),
        ).filter((folder) => folder != undefined);
        const missingFolders = new Set(
            await awaitedFilter(folders, async (folder) => !(await doesPathExist(folder))),
        );
        if (!missingFolders.size) {
            return false;
        }

        const dirsToRemove = snapshots.flatMap(({statesDir, states}) => {
            return listFolderStateDirsToRemove({
                statesDir,
                states,
                folders: missingFolders,
            });
        });
        const results = await Promise.allSettled(
            dirsToRemove.map((dir) => {
                return rm(dir, {
                    recursive: true,
                    force: true,
                });
            }),
        );
        results.forEach((result) => {
            if (result.status === 'rejected') {
                failures.push(result.reason);
            }
        });
        return results.length === failures.length ? false : undefined;
    });
    if (failures.length) {
        throw new AggregateError(failures, 'Could not prune every missing folder’s layout.');
    }
}

/**
 * Moves each pane group's state to the scope `renameScope` returns for it, for a plugin whose id
 * changed.
 */
export async function renameFolderStateScopes(renameScope: (scope: string) => string) {
    await changeUiLayout(async () => {
        await Promise.all(
            (await listFolderStatesDirs()).map(async (statesDir) => {
                await Promise.all(
                    (await readFolderStates(statesDir)).map(async (state) => {
                        const scope = state.scope && renameScope(state.scope);
                        if (scope === state.scope) {
                            return;
                        }
                        await writeFolderState({
                            statesDir,
                            state: {
                                ...state,
                                scope,
                            },
                        });
                        await rm(
                            toFolderStateDir({
                                ...state,
                                statesDir,
                            }),
                            {
                                recursive: true,
                                force: true,
                            },
                        );
                    }),
                );
            }),
        );
    });
}

/**
 * Moves the state of the folder's own pane group to the pane group `scope` in every account's
 * layout, as `changeLayout` changes it. Undefined from `changeLayout` drops the state instead.
 */
export async function moveFolderState({
    folder,
    scope,
    changeLayout,
}: Readonly<{
    folder: string;
    scope: string;
    changeLayout(state: Readonly<PaneGroupState>): PaneGroupState | undefined;
}>) {
    await changeUiLayout(async () => {
        await Promise.all(
            (await listFolderStatesDirs()).map(async (statesDir) => {
                const stateDir = toFolderStateDir({
                    statesDir,
                    folder,
                });
                const state = await readFolderState(stateDir);
                const changed =
                    state &&
                    changeLayout({
                        tabLayout: state.tabLayout,
                        tabSelection: state.tabSelection,
                    });
                if (changed) {
                    await writeFolderState({
                        statesDir,
                        state: {
                            ...changed,
                            folder,
                            scope,
                        },
                    });
                }
                await rm(stateDir, {
                    recursive: true,
                    force: true,
                });
            }),
        );
    });
}

/**
 * Gives `adminUserId` the layout kept from before accounts existed, each file of it only when they
 * have none of their own. Safe to run again.
 */
export async function adoptOwnerlessUiLayout(adminUserId: PublicUser['id']) {
    const ownerless = getUiLayoutPaths(undefined);
    const adopted = getUiLayoutPaths(adminUserId);
    await changeUiLayout(async () => {
        await mkdir(dirname(adopted.appLayoutPath), {
            recursive: true,
        });
        await Promise.all(
            (
                [
                    [
                        ownerless.appLayoutPath,
                        adopted.appLayoutPath,
                    ],
                    [
                        ownerless.folderStatesDir,
                        adopted.folderStatesDir,
                    ],
                ] as const
            ).map(
                async ([
                    from,
                    to,
                ]) => {
                    if (await doesPathExist(to)) {
                        return;
                    }
                    await rename(from, to).catch((error: unknown) => {
                        if (!hasErrorCode(error, 'ENOENT')) {
                            throw error;
                        }
                    });
                },
            ),
        );
    });
}
