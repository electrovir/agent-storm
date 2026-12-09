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
    getObjectTypedEntries,
    mapObjectValues,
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
    namedTabLayouts: optionalShape(
        recordShape({
            keys: '',
            values: sharedTabLayoutShape,
        }),
        {
            alsoUndefined: true,
        },
    ),
    tabLayoutChoices: optionalShape(
        recordShape({
            keys: '',
            values: '',
        }),
        {
            alsoUndefined: true,
        },
    ),
});

const folderStateShape = defineShape({
    /** The directory name is only a readable, collision-free key, so the path is kept here. */
    folder: '',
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
    folder: string;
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
    return join(statesDir, `${basename(folder)}-${hash}`);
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

/**
 * Every account's directory of folder states, and the one kept from before accounts existed, for
 * changes that follow a folder rather than an account.
 */
async function listFolderStatesDirs() {
    const userIds = await readdir(uiLayoutsDir).catch((): string[] => []);
    return [
        undefined,
        ...userIds,
    ].map((userId) => getUiLayoutPaths(userId).folderStatesDir);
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
        namedTabLayouts: appLayout?.namedTabLayouts || {},
        tabLayoutChoices: appLayout?.tabLayoutChoices || {},
    };
}

/** Every change runs inside the queue, so concurrent saves can't drop each other. */
const uiLayoutWriteQueue = new PromiseQueue();

/**
 * Each account's in-flight read. Concurrent loads share one read, and a write discards them all so
 * no load started before the write returns the layout from before it.
 */
const pendingUiLayoutReads = new Map<PublicUser['id'], Promise<UiLayout>>();

/** An account's layout. A missing app layout file is the default layout. A malformed one throws. */
export async function loadUiLayout(userId: PublicUser['id']): Promise<UiLayout> {
    const pending = pendingUiLayoutReads.get(userId);
    if (uiLayoutWriteQueue.size) {
        return await readUiLayout(userId);
    } else if (pending) {
        return await pending;
    }
    const reading = readUiLayout(userId);
    pendingUiLayoutReads.set(userId, reading);
    try {
        return await reading;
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
    return {
        tabLayouts: typedObjectFromEntries(
            folderStates.map((state) => {
                return [
                    toPaneGroupKey(state),
                    state.tabLayout,
                ];
            }),
        ),
        tabSelections: typedObjectFromEntries(
            folderStates.flatMap((state) => {
                return state.tabSelection
                    ? [
                          [
                              toPaneGroupKey(state),
                              state.tabSelection,
                          ],
                      ]
                    : [];
            }),
        ),
        ...appLayout,
    };
}

async function changeUiLayout(change: () => Promise<void>) {
    await uiLayoutWriteQueue.add(async () => {
        pendingUiLayoutReads.clear();
        await change();
        revision.value++;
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
        scope: string;
        layout: Readonly<SharedTabLayout>;
        selection: Readonly<TabSelection>;
    }> & {
        userId: PublicUser['id'];
        folder: string;
    }
>) {
    await changeUiLayout(async () => {
        /** A window that hasn't seen the folder's deletion yet mustn't bring its state back. */
        if (!(await doesPathExist(folder))) {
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
    return await loadUiLayout(userId);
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
        await writeAppLayoutChange(userId, change);
    });
}

/**
 * Writes an account's app layout file with `change`'s fields replacing the stored ones. Run it in
 * the queue.
 */
async function writeAppLayoutChange(
    userId: PublicUser['id'] | undefined,
    change: (
        existing: Readonly<Awaited<ReturnType<typeof readAppLayout>>>,
    ) => Partial<typeof appLayoutShape.runtimeType>,
) {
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

/**
 * An omitted `layout` deletes the layout named `name`, along with every choice of it, and clears it
 * from every pane group set to it.
 */
export async function saveNamedTabLayout({
    userId,
    name,
    layout,
}: Readonly<{
    userId: PublicUser['id'];
    name: string;
    layout?: Readonly<SharedTabLayout> | undefined;
}>) {
    await changeUiLayout(async () => {
        await writeAppLayoutChange(userId, (existing) => {
            return layout
                ? {
                      namedTabLayouts: {
                          ...existing.namedTabLayouts,
                          [name]: layout,
                      },
                  }
                : {
                      namedTabLayouts: omitObjectKeys(existing.namedTabLayouts, [
                          name,
                      ]),
                      tabLayoutChoices: typedObjectFromEntries(
                          getObjectTypedEntries(existing.tabLayoutChoices).filter(
                              ([
                                  ,
                                  choice,
                              ]) => choice !== name,
                          ),
                      ),
                  };
        });
        if (layout) {
            return;
        }
        const statesDir = getUiLayoutPaths(userId).folderStatesDir;
        const states = await readFolderStates(statesDir);
        await Promise.all(
            states
                .filter((state) => state.tabLayout.layoutName === name)
                .map(async (state) => {
                    await writeFolderState({
                        statesDir,
                        state: {
                            ...state,
                            tabLayout: omitObjectKeys(state.tabLayout, [
                                'layoutName',
                            ]),
                        },
                    });
                }),
        );
    });
    return await loadUiLayout(userId);
}

/**
 * Renames an account's layout named `name` to `newName`, along with every choice of it and every
 * pane group set to it. Does nothing when `newName` is empty or already taken.
 */
export async function renameNamedTabLayout({
    userId,
    name,
    newName,
}: Readonly<{
    userId: PublicUser['id'];
    name: string;
    newName: string;
}>) {
    await changeUiLayout(async () => {
        const existing = await readAppLayout(userId);
        if (
            !newName ||
            !Object.hasOwn(existing.namedTabLayouts, name) ||
            Object.hasOwn(existing.namedTabLayouts, newName)
        ) {
            return;
        }
        await writeAppLayoutChange(userId, () => {
            return {
                /** Rebuilt in order, so the renamed layout keeps its place. */
                namedTabLayouts: typedObjectFromEntries(
                    getObjectTypedEntries(existing.namedTabLayouts).map(
                        ([
                            layoutName,
                            layout,
                        ]) => {
                            return [
                                layoutName === name ? newName : layoutName,
                                layout,
                            ];
                        },
                    ),
                ),
                tabLayoutChoices: mapObjectValues(existing.tabLayoutChoices, (key, choice) => {
                    return choice === name ? newName : choice;
                }),
            };
        });
        const statesDir = getUiLayoutPaths(userId).folderStatesDir;
        const states = await readFolderStates(statesDir);
        await Promise.all(
            states
                .filter((state) => state.tabLayout.layoutName === name)
                .map(async (state) => {
                    await writeFolderState({
                        statesDir,
                        state: {
                            ...state,
                            tabLayout: {
                                ...state.tabLayout,
                                layoutName: newName,
                            },
                        },
                    });
                }),
        );
    });
    return await loadUiLayout(userId);
}

/** An empty `name` removes `key`'s choice from an account's layout. */
export async function saveTabLayoutChoice({
    userId,
    key,
    name,
}: Readonly<{
    userId: PublicUser['id'];
    key: string;
    name: string;
}>) {
    await changeAppLayout(userId, (existing) => {
        return {
            tabLayoutChoices: name
                ? {
                      ...existing.tabLayoutChoices,
                      [key]: name,
                  }
                : omitObjectKeys(existing.tabLayoutChoices, [
                      key,
                  ]),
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
                const scopedStates = (await readFolderStates(statesDir)).filter((state) => {
                    return state.folder === folder;
                });
                await Promise.all(
                    [
                        {
                            folder,
                        },
                        ...scopedStates,
                    ].map(async (state) => {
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

/** Deletes the state of folders that are gone, such as ones deleted while the server was down. */
export async function pruneFolderStates() {
    const statesDirs = await listFolderStatesDirs();
    const states = removeDuplicates(
        (await Promise.all(statesDirs.map(readFolderStates))).flat(),
        ({folder}) => folder,
    );
    await Promise.all(
        states.map(async ({folder}) => {
            if (!(await doesPathExist(folder))) {
                await deleteFolderState(folder);
            }
        }),
    );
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
