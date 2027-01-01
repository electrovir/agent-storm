import {type PublicUser, UserRole} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {
    ActivityKind,
    addRepoActivity,
    forgetActivity,
    getActivityLookup,
    mergeUnownedActivity,
    parseActivityStore,
    recordActivity,
} from './folder-activity.js';

const admin: PublicUser = {
    id: 'activity-test-admin' satisfies string as PublicUser['id'],
    username: 'activity-test-admin',
    role: UserRole.Admin,
};
const member: PublicUser = {
    id: 'activity-test-member' satisfies string as PublicUser['id'],
    username: 'activity-test-member',
    role: UserRole.Restricted,
};

function readEach(path: string) {
    return {
        admin: getActivityLookup({
            user: admin,
            kind: ActivityKind.Folder,
        })(path),
        member: getActivityLookup({
            user: member,
            kind: ActivityKind.Folder,
        })(path),
        server: getActivityLookup({
            user: undefined,
            kind: ActivityKind.Folder,
        })(path),
    };
}

describe(recordActivity.name, () => {
    it('stamps a folder and reads it back through any spelling of its path', () => {
        const folder = join(homedir(), 'agent-storm-activity-test');
        const before = Date.now();

        recordActivity({
            kind: ActivityKind.Folder,
            path: `${folder}/./`,
            user: member,
        });

        assert.isAtLeast(readEach(folder).member, before);
        forgetActivity({
            kind: ActivityKind.Folder,
            path: folder,
            user: undefined,
        });
    });

    it('keeps each account to its own activity, with unowned activity going to admins', () => {
        const memberFolder = join(homedir(), 'agent-storm-activity-member-test');
        const serverFolder = join(homedir(), 'agent-storm-activity-server-test');
        recordActivity({
            kind: ActivityKind.Folder,
            path: memberFolder,
            user: member,
        });
        recordActivity({
            kind: ActivityKind.Folder,
            path: serverFolder,
            user: undefined,
        });

        const seen = {
            memberFolder: readEach(memberFolder),
            serverFolder: readEach(serverFolder),
        };

        assert.deepEquals(
            {
                memberFolder: {
                    admin: seen.memberFolder.admin,
                    member: !!seen.memberFolder.member,
                    server: !!seen.memberFolder.server,
                },
                serverFolder: {
                    admin: !!seen.serverFolder.admin,
                    member: seen.serverFolder.member,
                    server: !!seen.serverFolder.server,
                },
            },
            {
                memberFolder: {
                    admin: 0,
                    member: true,
                    server: true,
                },
                serverFolder: {
                    admin: true,
                    member: 0,
                    server: true,
                },
            },
        );
        [
            memberFolder,
            serverFolder,
        ].forEach((path) => {
            forgetActivity({
                kind: ActivityKind.Folder,
                path,
                user: undefined,
            });
        });
    });

    it('reports 0 for a folder nobody has typed in', () => {
        assert.strictEquals(readEach(resolve('/tmp/agent-storm-never-typed-in')).server, 0);
    });

    it('applies unowned visibility to legacy activity with an empty owner', () => {
        const folder = resolve('/tmp/agent-storm-legacy-empty-owner');
        recordActivity({
            kind: ActivityKind.Folder,
            path: folder,
            user: {
                ...admin,
                id: '' satisfies string as PublicUser['id'],
            },
        });
        const initial = readEach(folder);
        forgetActivity({
            kind: ActivityKind.Folder,
            path: folder,
            user: member,
        });
        const afterMember = readEach(folder);
        forgetActivity({
            kind: ActivityKind.Folder,
            path: folder,
            user: admin,
        });
        assert.isAbove(initial.admin, 0);
        const visibleToAdmin = {
            admin: initial.admin,
            member: 0,
            server: initial.admin,
        };
        assert.deepEquals(
            {
                initial,
                afterMember,
                afterAdmin: readEach(folder),
            },
            {
                initial: visibleToAdmin,
                afterMember: visibleToAdmin,
                afterAdmin: {
                    admin: 0,
                    member: 0,
                    server: 0,
                },
            },
        );
    });
});

describe(addRepoActivity.name, () => {
    it('reads the allowlist once and keeps visible repos in their saved order', () => {
        const repos = [
            {
                path: '/repo-listed-first',
            },
            {
                path: '/repo-outside-access',
            },
            {
                path: '/repo-listed-last',
            },
        ];
        let allowlistReads = 0;
        const folders = new Proxy(
            [
                '/repo-listed-last',
                '/repo-listed-first',
            ],
            {
                get(target, key, receiver) {
                    if (key === '0' || key === '1') {
                        allowlistReads++;
                    }
                    return Reflect.get(target, key, receiver);
                },
            },
        );

        assert.deepEquals(
            {
                restricted: addRepoActivity({
                    repos,
                    user: {
                        ...member,
                        access: {
                            folders,
                        },
                    },
                }).map(({path}) => path),
                noFolders: addRepoActivity({
                    repos,
                    user: member,
                }),
                admin: addRepoActivity({
                    repos,
                    user: admin,
                }).map(({path}) => path),
                allowlistReads,
            },
            {
                restricted: [
                    '/repo-listed-first',
                    '/repo-listed-last',
                ],
                noFolders: [],
                admin: repos.map(({path}) => path),
                allowlistReads: folders.length,
            },
        );
    });

    it('reuses rows while their values match, with a fresh list for each poll', () => {
        const repo = {
            path: '/repo-activity-projection',
        };
        const repos = [
            repo,
        ];
        const repoUser = {
            ...member,
            access: {
                folders: [
                    repo.path,
                ],
            },
        };
        const initial = addRepoActivity({
            repos,
            user: repoUser,
        });
        try {
            recordActivity({
                kind: ActivityKind.Folder,
                path: repo.path,
                user: member,
            });
            const afterKeystroke = addRepoActivity({
                repos,
                user: repoUser,
            });
            assert.notStrictEquals(initial, afterKeystroke);
            assert.strictEquals(initial[0], afterKeystroke[0]);

            recordActivity({
                kind: ActivityKind.Hidden,
                path: repo.path,
                user: member,
            });
            const hidden = addRepoActivity({
                repos,
                user: repoUser,
            });
            assert.isNumber(hidden[0]?.hiddenAtMs);
            assert.isUndefined(initial[0]?.hiddenAtMs);
            assert.deepEquals(
                addRepoActivity({
                    repos,
                    user: admin,
                }),
                initial,
            );
        } finally {
            forgetActivity({
                kind: ActivityKind.Folder,
                path: repo.path,
                user: undefined,
            });
            forgetActivity({
                kind: ActivityKind.Hidden,
                path: repo.path,
                user: undefined,
            });
        }
    });
});

describe(forgetActivity.name, () => {
    it("drops only the stamps the account sees, or everyone's for the server", () => {
        const folder = join(homedir(), 'agent-storm-activity-forget-test');
        [
            admin,
            member,
        ].forEach((user) => {
            recordActivity({
                kind: ActivityKind.Repo,
                path: folder,
                user,
            });
        });

        forgetActivity({
            kind: ActivityKind.Repo,
            path: folder,
            user: admin,
        });
        const afterAdminForgets = !!getActivityLookup({
            user: member,
            kind: ActivityKind.Repo,
        })(folder);
        forgetActivity({
            kind: ActivityKind.Repo,
            path: folder,
            user: undefined,
        });

        assert.deepEquals(
            {
                afterAdminForgets,
                afterServerForgets: getActivityLookup({
                    user: undefined,
                    kind: ActivityKind.Repo,
                })(folder),
            },
            {
                afterAdminForgets: true,
                afterServerForgets: 0,
            },
        );
    });
});

describe(parseActivityStore.name, () => {
    it('keeps valid stamps and drops malformed ones', () => {
        const parsed = parseActivityStore(
            JSON.stringify({
                unowned: {
                    [ActivityKind.Folder]: {
                        [resolve('/tmp/good')]: 1_700_000_000_000,
                        [resolve('/tmp/string')]: 'nope',
                        [resolve('/tmp/zero')]: 0,
                        [resolve('/tmp/negative')]: -5,
                    },
                },
                byUser: {
                    [member.id]: {
                        [ActivityKind.Repo]: {
                            [resolve('/tmp/repo')]: 1_700_000_000_000,
                        },
                    },
                    [admin.id]: 'nope',
                },
            }),
        );

        assert.deepEquals(parsed, {
            unowned: {
                [ActivityKind.Folder]: {
                    [resolve('/tmp/good')]: 1_700_000_000_000,
                },
                [ActivityKind.Repo]: {},
                [ActivityKind.Hidden]: {},
            },
            byUser: {
                [member.id]: {
                    [ActivityKind.Folder]: {},
                    [ActivityKind.Repo]: {
                        [resolve('/tmp/repo')]: 1_700_000_000_000,
                    },
                    [ActivityKind.Hidden]: {},
                },
                [admin.id]: {
                    [ActivityKind.Folder]: {},
                    [ActivityKind.Repo]: {},
                    [ActivityKind.Hidden]: {},
                },
            },
        });
    });

    it('falls back to an empty store for contents that are not JSON', () => {
        assert.deepEquals(parseActivityStore('{not json'), {
            unowned: {
                [ActivityKind.Folder]: {},
                [ActivityKind.Repo]: {},
                [ActivityKind.Hidden]: {},
            },
            byUser: {},
        });
    });
});

describe(mergeUnownedActivity.name, () => {
    it("moves unowned stamps to the account, keeping each path's newer stamp", () => {
        assert.deepEquals(
            mergeUnownedActivity({
                store: {
                    unowned: {
                        [ActivityKind.Folder]: {
                            '/older-elsewhere': 5,
                            '/newer-elsewhere': 1,
                        },
                        [ActivityKind.Repo]: {
                            '/repo': 2,
                        },
                        [ActivityKind.Hidden]: {},
                    },
                    byUser: {
                        [admin.id]: {
                            [ActivityKind.Folder]: {
                                '/older-elsewhere': 3,
                                '/newer-elsewhere': 4,
                            },
                            [ActivityKind.Repo]: {},
                            [ActivityKind.Hidden]: {},
                        },
                        [member.id]: {
                            [ActivityKind.Folder]: {
                                '/member-only': 9,
                            },
                            [ActivityKind.Repo]: {},
                            [ActivityKind.Hidden]: {},
                        },
                    },
                },
                userId: admin.id,
            }),
            {
                unowned: {
                    [ActivityKind.Folder]: {},
                    [ActivityKind.Repo]: {},
                    [ActivityKind.Hidden]: {},
                },
                byUser: {
                    [admin.id]: {
                        [ActivityKind.Folder]: {
                            '/older-elsewhere': 5,
                            '/newer-elsewhere': 4,
                        },
                        [ActivityKind.Repo]: {
                            '/repo': 2,
                        },
                        [ActivityKind.Hidden]: {},
                    },
                    [member.id]: {
                        [ActivityKind.Folder]: {
                            '/member-only': 9,
                        },
                        [ActivityKind.Repo]: {},
                        [ActivityKind.Hidden]: {},
                    },
                },
            },
        );
    });

    it('gives an account with no activity yet the unowned stamps', () => {
        assert.deepEquals(
            mergeUnownedActivity({
                store: {
                    unowned: {
                        [ActivityKind.Folder]: {
                            '/folder': 1,
                        },
                        [ActivityKind.Repo]: {},
                        [ActivityKind.Hidden]: {},
                    },
                    byUser: {},
                },
                userId: admin.id,
            }).byUser,
            {
                [admin.id]: {
                    [ActivityKind.Folder]: {
                        '/folder': 1,
                    },
                    [ActivityKind.Repo]: {},
                    [ActivityKind.Hidden]: {},
                },
            },
        );
    });
});
