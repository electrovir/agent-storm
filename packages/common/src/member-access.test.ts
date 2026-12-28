import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {canAccessActivity, canAccessFolder, canAccessPane} from './member-access.js';

const restricted = {
    folders: ['/repo'],
    panes: ['shell'],
};

describe(canAccessFolder.name, () => {
    it('allows anything without access and only listed repos with it', () => {
        assert.isTrue(
            canAccessFolder({
                access: undefined,
                repoPath: '/other',
            }),
        );
        assert.isTrue(
            canAccessFolder({
                access: restricted,
                repoPath: '/repo',
            }),
        );
        assert.isFalse(
            canAccessFolder({
                access: restricted,
                repoPath: '/other',
            }),
        );
    });
});

describe(canAccessPane.name, () => {
    it('treats an omitted list as allowing everything', () => {
        assert.isTrue(
            canAccessPane({
                access: restricted,
                paneId: 'shell',
            }),
        );
        assert.isFalse(
            canAccessPane({
                access: restricted,
                paneId: 'files',
            }),
        );
        assert.isTrue(
            canAccessPane({
                access: {
                    folders: [],
                },
                paneId: 'files',
            }),
        );
    });
});

describe(canAccessActivity.name, () => {
    it('treats an omitted list as allowing everything', () => {
        assert.isTrue(
            canAccessActivity({
                access: restricted,
                activityId: 'build',
            }),
        );
        assert.isFalse(
            canAccessActivity({
                access: {
                    folders: [],
                    activities: [],
                },
                activityId: 'build',
            }),
        );
    });
});
