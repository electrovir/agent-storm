import {assert} from '@augment-vir/assert';
import {type SelectFrom} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {getMemberAccess, isInAudience, type PublicUser} from './auth-api.js';
import {aiChatPaneId, buildPluginId, reviewActivityId, ThreadOrigin} from './build-threads.js';
import {UserRole} from './generated/enums.js';

function createUser({
    id,
    role,
    access,
}: Readonly<SelectFrom<PublicUser, {role: true; access: true}> & {id: string}>) {
    return {
        id: id satisfies string as PublicUser['id'],
        role,
        access,
    };
}

const admin = createUser({
    id: 'admin-id',
    role: UserRole.Admin,
    access: undefined,
});

function createMember(access: PublicUser['access']) {
    return createUser({
        id: 'member-id',
        role: UserRole.Restricted,
        access,
    });
}

describe(getMemberAccess.name, () => {
    it('returns access only for restricted members', () => {
        assert.deepEquals(getMemberAccess(admin), undefined);
        assert.deepEquals(getMemberAccess(undefined), undefined);
        assert.deepEquals(
            getMemberAccess(
                createMember({
                    folders: ['/a'],
                }),
            ),
            {
                folders: ['/a'],
            },
        );
    });

    it('gives a restricted member with no access no folders', () => {
        assert.deepEquals(getMemberAccess(createMember(undefined)), {
            folders: [],
        });
    });
});

describe(isInAudience.name, () => {
    const member = createMember({
        folders: ['/a'],
        activities: [buildPluginId],
        panes: [aiChatPaneId],
    });

    it('never filters an admin by origin, folder, or activity', () => {
        assert.isTrue(
            isInAudience({
                user: admin,
                audience: {
                    threadOrigin: ThreadOrigin.Review,
                    repoPath: '/b',
                },
                activity: 'anything',
            }),
        );
    });

    it('filters a restricted member by folder', () => {
        assert.deepEquals(
            [
                '/a',
                '/b',
            ].map((repoPath) => {
                return isInAudience({
                    user: member,
                    audience: {
                        repoPath,
                        ownerUserId: member.id,
                    },
                });
            }),
            [
                true,
                false,
            ],
        );
    });

    it('prefers the repoPath parameter over the audience repoPath', () => {
        assert.isFalse(
            isInAudience({
                user: member,
                repoPath: '/b',
                audience: {
                    repoPath: '/a',
                    ownerUserId: member.id,
                },
            }),
        );
    });

    it('filters a restricted member by thread origin', () => {
        assert.deepEquals(
            [
                ThreadOrigin.User,
                ThreadOrigin.SideChat,
                ThreadOrigin.Review,
            ].map((threadOrigin) => {
                return isInAudience({
                    user: member,
                    audience: {
                        threadOrigin,
                        ownerUserId: member.id,
                    },
                });
            }),
            [
                true,
                true,
                false,
            ],
        );
    });

    it('filters a restricted member by activity, even with no audience', () => {
        assert.deepEquals(
            [
                buildPluginId,
                reviewActivityId,
            ].map((activity) => {
                return isInAudience({
                    user: member,
                    audience: undefined,
                    activity,
                });
            }),
            [
                true,
                false,
            ],
        );
    });

    it('allows every activity when the member has no activity list', () => {
        assert.isTrue(
            isInAudience({
                user: createMember({
                    folders: [],
                }),
                audience: undefined,
                activity: reviewActivityId,
            }),
        );
    });

    it('sends owned data only to its owner, and ownerless data to admins', () => {
        assert.deepEquals(
            [
                isInAudience({
                    user: member,
                    audience: {
                        ownerUserId: 'someone-else',
                    },
                }),
                isInAudience({
                    user: member,
                    audience: {},
                }),
                isInAudience({
                    user: admin,
                    audience: {},
                }),
                isInAudience({
                    user: member,
                    audience: undefined,
                }),
            ],
            [
                false,
                false,
                true,
                true,
            ],
        );
    });
});
