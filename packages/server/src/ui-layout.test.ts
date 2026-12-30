import {PaneKind, toPaneGroupKey, type PublicUser} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdtempSync, rmSync} from 'node:fs';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

/** The data folder is read when the modules load, so it's set before they're imported. */
const dataDir = mkdtempSync(join(tmpdir(), 'agent-storm-ui-layout-'));
process.env.AGENT_STORM_DATA_DIR = dataDir;
process.once('exit', () => {
    rmSync(dataDir, {
        recursive: true,
        force: true,
    });
});
const {
    adoptOwnerlessUiLayout,
    changeAppLayout,
    loadUiLayout,
    pruneFolderStates,
    readUiLayoutRevision,
    saveHiddenPullRequest,
    saveTabLayout,
} = await import('./ui-layout.js');

const adminId = 'admin-1' satisfies string as PublicUser['id'];
const laterAdminId = 'admin-2' satisfies string as PublicUser['id'];
const memberId = 'member-1' satisfies string as PublicUser['id'];

function saveMainTabOrder(
    userId: PublicUser['id'] | undefined,
    mainTabOrder: ReadonlyArray<string>,
) {
    return changeAppLayout(userId, () => {
        return {
            mainTabOrder: [
                ...mainTabOrder,
            ],
        };
    });
}

describe(loadUiLayout.name, () => {
    it('loads the layout a save made while another load was reading', async () => {
        const concurrentLoads = Promise.all([
            loadUiLayout(memberId),
            loadUiLayout(memberId),
        ]);
        await saveMainTabOrder(memberId, [
            'saved-tab',
        ]);
        await concurrentLoads;
        assert.deepEquals((await loadUiLayout(memberId)).mainTabOrder, [
            'saved-tab',
        ]);
    });

    it("keeps each account's layout apart, and gives the admin the one from before accounts", async () => {
        await saveMainTabOrder(undefined, [
            'ownerless-tab',
        ]);
        await saveMainTabOrder(memberId, [
            'member-tab',
        ]);
        await adoptOwnerlessUiLayout(adminId);
        /** Running again, as each start does, must not hand the layout to a later admin. */
        await adoptOwnerlessUiLayout(laterAdminId);

        assert.deepEquals(
            {
                admin: (await loadUiLayout(adminId)).mainTabOrder,
                laterAdmin: (await loadUiLayout(laterAdminId)).mainTabOrder,
                member: (await loadUiLayout(memberId)).mainTabOrder,
            },
            {
                admin: [
                    'ownerless-tab',
                ],
                laterAdmin: [],
                member: [
                    'member-tab',
                ],
            },
        );
    });
});

describe(saveHiddenPullRequest.name, () => {
    it('keeps PRs other windows hid at the same time, and shows only the given one again', async () => {
        const userId = 'hiding-member' satisfies string as PublicUser['id'];
        await Promise.all(
            [
                'owner/first/1',
                'owner/second/2',
                'owner/first/1',
            ].map((key) => {
                return saveHiddenPullRequest({
                    userId,
                    key,
                    isHidden: true,
                });
            }),
        );
        const {hiddenPullRequests} = await loadUiLayout(userId);
        const afterUnhide = await saveHiddenPullRequest({
            userId,
            key: 'owner/first/1',
            isHidden: false,
        });
        assert.deepEquals(
            {
                hiddenPullRequests,
                afterUnhide: afterUnhide.hiddenPullRequests,
            },
            {
                hiddenPullRequests: [
                    'owner/first/1',
                    'owner/second/2',
                ],
                afterUnhide: [
                    'owner/second/2',
                ],
            },
        );
    });
});

const layout = {
    rootId: 'main',
    nextNodeId: 1,
    tabs: {
        visible: {
            id: 'visible',
            kind: PaneKind.Shell,
        },
    },
    groups: {
        main: {
            tabIds: [
                'visible',
            ],
        },
    },
    splits: {},
};
const selection = {
    activeGroupId: 'main',
    activeTabIdByGroup: {
        main: 'visible',
    },
};

describe(saveTabLayout.name, () => {
    it('returns the revision of the saved layout snapshot', async () => {
        const userId = 'layout-revision-member' satisfies string as PublicUser['id'];
        const saved = await saveTabLayout({
            userId,
            scope: 'page',
            layout,
            selection,
        });
        assert.strictEquals(saved.uiLayoutRevision, readUiLayoutRevision());
    });
});

describe(pruneFolderStates.name, () => {
    it("keeps a page's layout, which has no folder", async () => {
        await saveTabLayout({
            userId: laterAdminId,
            folder: undefined,
            scope: 'page',
            layout,
            selection,
        });
        await pruneFolderStates();
        assert.deepEquals((await loadUiLayout(laterAdminId)).tabLayouts, {
            [toPaneGroupKey({
                folder: undefined,
                scope: 'page',
            })]: layout,
        });
    });

    it('saves nothing for a layout with neither a folder nor a page', async () => {
        const {tabLayouts} = await loadUiLayout(laterAdminId);
        const saved = await saveTabLayout({
            userId: laterAdminId,
            folder: undefined,
            layout,
            selection,
        });
        assert.deepEquals(saved.tabLayouts, tabLayouts);
    });

    it('prunes missing checkouts across accounts in one revision and keeps live groups', async () => {
        const root = await mkdtemp(join(tmpdir(), 'agent-storm-ui-checkouts-'));
        try {
            const liveFolder = join(root, 'live');
            const missingFolder = join(root, 'missing');
            const otherMissingFolder = join(root, 'other-missing');
            await Promise.all(
                [
                    liveFolder,
                    missingFolder,
                    otherMissingFolder,
                ].map((folder) => mkdir(folder)),
            );
            const scope = 'review';
            await Promise.all(
                [
                    {
                        userId: adminId,
                        folder: liveFolder,
                    },
                    {
                        userId: memberId,
                        folder: liveFolder,
                        scope,
                    },
                    {
                        userId: adminId,
                        folder: missingFolder,
                        scope,
                    },
                    {
                        userId: memberId,
                        folder: missingFolder,
                    },
                    {
                        userId: memberId,
                        folder: otherMissingFolder,
                        scope,
                    },
                ].map((target) => {
                    return saveTabLayout({
                        ...target,
                        layout,
                        selection,
                    });
                }),
            );
            await Promise.all(
                [
                    missingFolder,
                    otherMissingFolder,
                ].map((folder) => {
                    return rm(folder, {
                        recursive: true,
                    });
                }),
            );
            const originalRevision = readUiLayoutRevision();
            await pruneFolderStates();
            const prunedRevision = readUiLayoutRevision();
            await pruneFolderStates();
            const [
                adminLayout,
                memberLayout,
            ] = await Promise.all([
                loadUiLayout(adminId),
                loadUiLayout(memberId),
            ]);
            const scopedLiveKey = toPaneGroupKey({
                folder: liveFolder,
                scope,
            });
            assert.deepEquals(
                {
                    adminLayouts: adminLayout.tabLayouts,
                    adminSelections: adminLayout.tabSelections,
                    memberLayouts: memberLayout.tabLayouts,
                    memberSelections: memberLayout.tabSelections,
                    revisionDelta: prunedRevision - originalRevision,
                    repeatRevisionDelta: readUiLayoutRevision() - prunedRevision,
                },
                {
                    adminLayouts: {
                        [liveFolder]: layout,
                    },
                    adminSelections: {
                        [liveFolder]: selection,
                    },
                    memberLayouts: {
                        [scopedLiveKey]: layout,
                    },
                    memberSelections: {
                        [scopedLiveKey]: selection,
                    },
                    revisionDelta: 1,
                    repeatRevisionDelta: 0,
                },
            );
        } finally {
            await rm(root, {
                recursive: true,
                force: true,
            });
        }
    });
});
