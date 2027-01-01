import {PaneKind, UserRole, type PublicUser, type SessionMeta} from '@agent-storm/common';
import {assert, assertWrap} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {runAsUser} from './request-user.js';
import {
    adoptOwnerlessSessionsInStore,
    assertSessionVisible,
    createFolderSession,
    findFolderSession,
    findOrCreateFirstSession,
    forgetFolderSessions,
    getFolderSessions,
    moveFolderSessions,
    parseSessionStore,
    reconcileFolderSessions,
    removeFolderSession,
    renameFolderSession,
    resolveSessionId,
} from './sessions.js';

/**
 * The store is a module-level singleton persisted to a file that outlives the test process, so
 * tests must not share folder paths — a fixed path would accumulate sessions across runs and drift.
 * A fresh temp directory per test keeps each one hermetic.
 */
function storedSession(overrides: Readonly<Partial<SessionMeta>>): SessionMeta {
    return {
        id: 'stored',
        name: '',
        ...overrides,
    };
}

async function withTempFolder(run: (folder: string) => Promise<void>): Promise<void> {
    const folder = await mkdtemp(join(tmpdir(), 'agent-storm-sessions-'));
    try {
        await run(folder);
    } finally {
        await forgetFolderSessions(folder);
        await rm(folder, {
            recursive: true,
            force: true,
        });
    }
}

describe(getFolderSessions.name, () => {
    it('materializes a default session for an unknown folder', async () => {
        await withTempFolder(async (folder) => {
            const sessions = await getFolderSessions(folder);

            assert.isLengthExactly(sessions.shell, 1);
            /**
             * The first session must use the shared default id: an attach that carries no
             * `sessionId` resolves to that same value, so any other id here would strand it on a
             * PTY with no tab.
             */
            assert.strictEquals(sessions.shell[0].id, 'default');
        });
    });

    it('treats differently-written paths for the same folder as one entry', async () => {
        await withTempFolder(async (folder) => {
            const created = await createFolderSession({
                folder,
                kind: PaneKind.Shell,
            });
            /** A trailing `/.` must resolve to the same store key. */
            const viaOtherSpelling = await getFolderSessions(`${folder}/./`);

            assert.isLengthExactly(created.shell, 2);
            assert.deepEquals(
                viaOtherSpelling.shell.map((session) => session.id),
                created.shell.map((session) => session.id),
            );
        });
    });

    it('shares default sessions across concurrent reads', async () => {
        await withTempFolder(async (folder) => {
            const [
                first,
                second,
            ] = await Promise.all([
                getFolderSessions(folder),
                getFolderSessions(`${folder}/./`),
            ]);

            assert.deepEquals(first, second);
        });
    });
});

describe(createFolderSession.name, () => {
    it('appends sessions with unique ids', async () => {
        await withTempFolder(async (folder) => {
            const afterFirst = await createFolderSession({
                folder,
                kind: PaneKind.Shell,
            });
            const afterSecond = await createFolderSession({
                folder,
                kind: PaneKind.Shell,
            });

            assert.isLengthExactly(afterFirst.shell, 2);
            assert.isLengthExactly(afterSecond.shell, 3);
            /** Ids must be unique or two tabs would drive the same PTY. */
            assert.strictEquals(new Set(afterSecond.shell.map((session) => session.id)).size, 3);
        });
    });

    it('keeps a new tab when another tab is renamed concurrently', async () => {
        await withTempFolder(async (folder) => {
            const original = assertWrap.isDefined((await getFolderSessions(folder)).shell[0]);
            const [created] = await Promise.all([
                createFolderSession({
                    folder,
                    kind: PaneKind.Shell,
                }),
                renameFolderSession({
                    folder,
                    kind: PaneKind.Shell,
                    sessionId: original.id,
                    name: 'Renamed tab',
                }),
            ]);

            assert.deepEquals((await getFolderSessions(folder)).shell, [
                {
                    ...original,
                    name: 'Renamed tab',
                },
                assertWrap.isDefined(created.shell.at(-1)),
            ]);
        });
    });
});

describe(findOrCreateFirstSession.name, () => {
    it('shares a replacement tab across concurrent opens', async () => {
        await withTempFolder(async (folder) => {
            const initial = await getFolderSessions(folder);
            const target = {
                folder,
                kind: PaneKind.Shell,
            };
            await removeFolderSession({
                ...target,
                sessionId: assertWrap.isDefined(initial.shell[0]).id,
            });
            const [
                first,
                second,
            ] = await Promise.all([
                findOrCreateFirstSession(target),
                findOrCreateFirstSession(target),
            ]);

            assert.strictEquals(first, second);
            assert.deepEquals(
                (await getFolderSessions(folder)).shell.map(({id}) => id),
                [
                    first,
                ],
            );
        });
    });
});

describe(renameFolderSession.name, () => {
    it('sets and clears a session name', async () => {
        await withTempFolder(async (folder) => {
            const kind = PaneKind.Shell;
            const initial = await createFolderSession({
                folder,
                kind,
            });
            const target = {
                folder,
                kind,
                sessionId: assertWrap.isDefined(initial[kind][1]).id,
            };
            assert.strictEquals((await findFolderSession(target))?.name, '');

            await renameFolderSession({
                ...target,
                name: '  backend  ',
            });
            assert.strictEquals((await findFolderSession(target))?.name, 'backend');

            await renameFolderSession({
                ...target,
                name: '',
            });
            assert.strictEquals((await findFolderSession(target))?.name, '');
        });
    });
});

describe(removeFolderSession.name, () => {
    it('removes the last session of a kind and keeps the kind empty', async () => {
        await withTempFolder(async (folder) => {
            const initial = await getFolderSessions(folder);

            const result = await removeFolderSession({
                folder,
                kind: PaneKind.Shell,
                sessionId: initial.shell[0]?.id || '',
            });

            assert.isTrue(result.removed);
            assert.isLengthExactly(result.sessions.shell, 0);
            assert.isLengthExactly((await getFolderSessions(folder)).shell, 0);
        });
    });

    it('removes a session once a sibling exists', async () => {
        await withTempFolder(async (folder) => {
            const created = await createFolderSession({
                folder,
                kind: PaneKind.Shell,
            });
            const doomedId = created.shell[1]?.id || '';

            const result = await removeFolderSession({
                folder,
                kind: PaneKind.Shell,
                sessionId: doomedId,
            });

            assert.isTrue(result.removed);
            assert.isLengthExactly(result.sessions.shell, 1);
            assert.isFalse(result.sessions.shell.some((session) => session.id === doomedId));
        });
    });
});

describe(reconcileFolderSessions.name, () => {
    it('adopts a live pty that has no stored tab', async () => {
        await withTempFolder(async (folder) => {
            const reconciled = await reconcileFolderSessions({
                folder,
                readLiveSessionIds() {
                    return {
                        [PaneKind.Shell]: ['orphaned-pty'],
                    };
                },
            });

            /**
             * An unlisted PTY would be invisible in the UI while still running an agent process, so
             * it gets a tab appended rather than being left unreachable.
             */
            assert.isTrue(reconciled.shell.some((session) => session.id === 'orphaned-pty'));
        });
    });

    it('re-reads live sessions when a tab closes during reconciliation', async () => {
        await withTempFolder(async (folder) => {
            const kind = PaneKind.Shell;
            const initial = await getFolderSessions(folder);
            const sessionId = assertWrap.isDefined(initial[kind][0]).id;
            const started = Promise.withResolvers<void>();
            const oldIds = Promise.withResolvers<ReadonlyArray<string>>();
            const currentIds = ['orphaned-pty'];
            const replies = [
                oldIds.promise,
                currentIds,
            ].values();

            const reconciled = reconcileFolderSessions({
                folder,
                async readLiveSessionIds() {
                    started.resolve();
                    return {
                        [kind]: await assertWrap.isDefined(replies.next().value),
                    };
                },
            });
            await started.promise;
            const {removed} = await removeFolderSession({
                folder,
                kind,
                sessionId,
            });
            oldIds.resolve([
                sessionId,
                ...currentIds,
            ]);

            assert.deepEquals(
                {
                    removed,
                    returnedIds: (await reconciled)[kind].map(({id}) => id),
                    storedIds: (await getFolderSessions(folder))[kind].map(({id}) => id),
                },
                {
                    removed: true,
                    returnedIds: currentIds,
                    storedIds: currentIds,
                },
            );
        });
    });
});

describe(resolveSessionId.name, () => {
    it('rejects a closed tab when the supplied session is required', async () => {
        await withTempFolder(async (folder) => {
            const kind = PaneKind.Shell;
            const created = await createFolderSession({
                folder,
                kind,
            });
            const sessionId = assertWrap.isDefined(created[kind].at(-1)).id;
            await removeFolderSession({
                folder,
                kind,
                sessionId,
            });

            await assert.throws(
                resolveSessionId({
                    folder,
                    kind,
                    sessionId,
                    requireRequestedSession: true,
                }),
                {
                    matchMessage: 'That terminal tab is no longer available.',
                },
            );
            assert.strictEquals(
                await resolveSessionId({
                    folder,
                    kind,
                    sessionId: undefined,
                    requireRequestedSession: true,
                }),
                assertWrap.isDefined(created[kind][0]).id,
            );
        });
    });

    it('falls back to the first session for unknown or missing ids', async () => {
        await withTempFolder(async (folder) => {
            const initial = await getFolderSessions(folder);
            const firstId = initial.shell[0]?.id || '';

            assert.strictEquals(
                await resolveSessionId({
                    folder,
                    kind: PaneKind.Shell,
                    sessionId: 'not-a-real-session',
                }),
                firstId,
            );
            assert.strictEquals(
                await resolveSessionId({
                    folder,
                    kind: PaneKind.Shell,
                    sessionId: undefined,
                }),
                firstId,
            );
        });
    });

    it('rejects a required tab the account cannot see and falls back to its own tab', async () => {
        await withTempFolder(async (folder) => {
            const kind = PaneKind.Shell;
            const sessionId = assertWrap.isDefined((await getFolderSessions(folder))[kind][0]).id;
            await runAsUser(
                {
                    id: 'sessions-test-member' satisfies string as PublicUser['id'],
                    username: 'sessions-test-member',
                    role: UserRole.Restricted,
                },
                async () => {
                    const ownSession = assertWrap.isDefined(
                        (
                            await createFolderSession({
                                folder,
                                kind,
                            })
                        )[kind][0],
                    );
                    const request = {
                        folder,
                        kind,
                        sessionId,
                    };
                    await assert.throws(
                        resolveSessionId({
                            ...request,
                            requireRequestedSession: true,
                        }),
                        {
                            matchMessage: 'That terminal tab is no longer available.',
                        },
                    );
                    assert.strictEquals(await resolveSessionId(request), ownSession.id);
                },
            );
        });
    });

    it('keeps an id that exists', async () => {
        await withTempFolder(async (folder) => {
            const created = await createFolderSession({
                folder,
                kind: PaneKind.Shell,
            });
            const secondId = created.shell[1]?.id || '';

            assert.strictEquals(
                await resolveSessionId({
                    folder,
                    kind: PaneKind.Shell,
                    sessionId: secondId,
                }),
                secondId,
            );
        });
    });
});

describe(assertSessionVisible.name, () => {
    it("lets an account reach only its own tabs, and only admins reach a tab the store doesn't list", async () => {
        await withTempFolder(async (folder) => {
            const kind = PaneKind.Shell;
            const member = {
                id: 'member-1' satisfies string as PublicUser['id'],
                username: 'member',
                role: UserRole.Restricted,
            };
            const admin = {
                id: 'admin-1' satisfies string as PublicUser['id'],
                username: 'admin',
                role: UserRole.Admin,
            };
            const memberSessionId = assertWrap.isDefined(
                (
                    await runAsUser(member, () => {
                        return createFolderSession({
                            folder,
                            kind,
                        });
                    })
                )[kind].at(-1),
            ).id;

            async function isVisible({
                user,
                sessionId,
            }: Readonly<{user: Readonly<PublicUser>; sessionId: string}>) {
                try {
                    await runAsUser(user, () => {
                        return assertSessionVisible({
                            folder,
                            kind,
                            sessionId,
                        });
                    });
                    return true;
                } catch {
                    return false;
                }
            }

            assert.deepEquals(
                {
                    memberOwn: await isVisible({
                        user: member,
                        sessionId: memberSessionId,
                    }),
                    memberUnlisted: await isVisible({
                        user: member,
                        sessionId: 'unlisted',
                    }),
                    adminMembers: await isVisible({
                        user: admin,
                        sessionId: memberSessionId,
                    }),
                    adminUnlisted: await isVisible({
                        user: admin,
                        sessionId: 'unlisted',
                    }),
                },
                {
                    memberOwn: true,
                    memberUnlisted: false,
                    adminMembers: false,
                    adminUnlisted: true,
                },
            );
        });
    });
});

describe(forgetFolderSessions.name, () => {
    it('drops a folder so a later folder at the same path starts clean', async () => {
        await withTempFolder(async (folder) => {
            const created = await createFolderSession({
                folder,
                kind: PaneKind.Shell,
            });
            await renameFolderSession({
                folder,
                kind: PaneKind.Shell,
                sessionId: created.shell[1]?.id || '',
                name: 'from-a-deleted-worktree',
            });

            await forgetFolderSessions(folder);
            const afterForget = await getFolderSessions(folder);

            /**
             * Worktree paths are derived from the worktree name, so recreating one with a
             * previously-used name lands on this same path. Without the prune it would inherit the
             * old incarnation's tabs and names.
             */
            assert.isLengthExactly(afterForget.shell, 1);
            assert.strictEquals(afterForget.shell[0].name, '');
        });
    });
});

describe(moveFolderSessions.name, () => {
    it("gives the new folder the old folder's tabs", async () => {
        await withTempFolder(async (from) => {
            await withTempFolder(async (to) => {
                await renameFolderSession({
                    folder: from,
                    kind: PaneKind.Shell,
                    sessionId: (await getFolderSessions(from)).shell[0]?.id || '',
                    name: 'moved',
                });
                await moveFolderSessions({
                    from,
                    to,
                });
                assert.deepEquals(
                    {
                        from: (await getFolderSessions(from)).shell.map(({name}) => name),
                        to: (await getFolderSessions(to)).shell.map(({name}) => name),
                    },
                    {
                        from: [
                            '',
                        ],
                        to: [
                            'moved',
                        ],
                    },
                );
            });
        });
    });
});

describe(parseSessionStore.name, () => {
    it('yields an empty store for unusable contents', () => {
        /**
         * A truncated or hand-mangled cache file must cost tab names at worst — never throw, which
         * on the read path would take the backend down at startup.
         */
        assert.deepEquals(parseSessionStore('{ this is not json'), {});
        assert.deepEquals(parseSessionStore('null'), {});
        assert.deepEquals(parseSessionStore('[]'), {});
    });

    it('drops folders that do not match the shape, and sessions with no id', () => {
        const parsed = parseSessionStore(
            JSON.stringify({
                [resolve('/tmp/keeps-valid')]: {
                    shell: [
                        storedSession({
                            id: 'a',
                            name: 'named',
                        }),
                        storedSession({
                            id: '',
                        }),
                    ],
                },
                [resolve('/tmp/drops-missing-fields')]: {
                    shell: [
                        {
                            id: 'b',
                        },
                    ],
                },
            }),
        );

        assert.deepEquals(parsed, {
            [resolve('/tmp/keeps-valid')]: {
                shell: [
                    storedSession({
                        id: 'a',
                        name: 'named',
                    }),
                ],
            },
        });
    });
});

describe(adoptOwnerlessSessionsInStore.name, () => {
    it('gives the account only the tabs that have no owner', () => {
        const adminId = 'sessions-test-admin' satisfies string as PublicUser['id'];
        const memberId = 'sessions-test-member' satisfies string as PublicUser['id'];
        assert.deepEquals(
            adoptOwnerlessSessionsInStore({
                store: {
                    '/folder': {
                        [PaneKind.Shell]: [
                            storedSession({
                                id: 'unowned',
                            }),
                            storedSession({
                                id: 'member',
                                ownerUserId: memberId,
                            }),
                        ],
                    },
                },
                userId: adminId,
            }),
            {
                '/folder': {
                    [PaneKind.Shell]: [
                        storedSession({
                            id: 'unowned',
                            ownerUserId: adminId,
                        }),
                        storedSession({
                            id: 'member',
                            ownerUserId: memberId,
                        }),
                    ],
                },
            },
        );
    });

    it('leaves an empty store empty', () => {
        assert.deepEquals(
            adoptOwnerlessSessionsInStore({
                store: {},
                userId: 'sessions-test-admin' satisfies string as PublicUser['id'],
            }),
            {},
        );
    });
});
