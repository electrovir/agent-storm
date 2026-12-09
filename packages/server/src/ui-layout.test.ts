import {type PublicUser} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdtempSync, rmSync} from 'node:fs';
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
    renameNamedTabLayout,
    saveNamedTabLayout,
    saveTabLayout,
    saveTabLayoutChoice,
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

describe(saveNamedTabLayout.name, () => {
    const layout = {
        tabs: {
            chat: {
                id: 'chat',
                kind: 'ai-chat',
            },
        },
        groups: {
            n0: {
                tabIds: [
                    'chat',
                ],
            },
        },
        splits: {},
        rootId: 'n0',
        nextNodeId: 1,
    };

    /** Each test saves into its own account, so tests don't depend on each other. */
    async function saveLayouts(userId: PublicUser['id']) {
        await saveNamedTabLayout({
            userId,
            name: 'Build',
            layout,
        });
        await saveNamedTabLayout({
            userId,
            name: 'Review',
            layout,
        });
        await saveTabLayoutChoice({
            userId,
            key: 'new-thread',
            name: 'Build',
        });
        await saveTabLayoutChoice({
            userId,
            key: 'new-review',
            name: 'Review',
        });
    }

    it('saves named layouts per account, and deleting one removes every choice of it', async () => {
        const userId = 'layouts-delete' satisfies string as PublicUser['id'];
        await saveLayouts(userId);
        assert.deepEquals((await loadUiLayout(userId)).namedTabLayouts, {
            Build: layout,
            Review: layout,
        });
        assert.deepEquals((await loadUiLayout(memberId)).namedTabLayouts, {});

        await saveNamedTabLayout({
            userId,
            name: 'Build',
        });
        const loaded = await loadUiLayout(userId);
        assert.deepEquals(Object.keys(loaded.namedTabLayouts), [
            'Review',
        ]);
        assert.deepEquals(loaded.tabLayoutChoices, {
            'new-review': 'Review',
        });
    });

    it('clears a deleted layout from the threads set to it', async () => {
        const userId = 'layouts-delete-threads' satisfies string as PublicUser['id'];
        /** A folder that exists, since saving a thread's tabs skips folders that are gone. */
        const folder = mkdtempSync(join(tmpdir(), 'agent-storm-ui-layout-folder-'));
        await saveLayouts(userId);
        await saveTabLayout({
            userId,
            folder,
            layout: {
                ...layout,
                layoutName: 'Build',
            },
        });
        await saveNamedTabLayout({
            userId,
            name: 'Build',
        });

        assert.isUndefined((await loadUiLayout(userId)).tabLayouts[folder]?.layoutName);
        rmSync(folder, {
            recursive: true,
            force: true,
        });
    });

    it('renames a layout along with its choices, and refuses a taken name', async () => {
        const userId = 'layouts-rename' satisfies string as PublicUser['id'];
        await saveLayouts(userId);
        await renameNamedTabLayout({
            userId,
            name: 'Review',
            newName: 'Code review',
        });
        const renamed = await loadUiLayout(userId);
        assert.deepEquals(Object.keys(renamed.namedTabLayouts), [
            'Build',
            'Code review',
        ]);
        assert.deepEquals(renamed.tabLayoutChoices, {
            'new-thread': 'Build',
            'new-review': 'Code review',
        });

        await renameNamedTabLayout({
            userId,
            name: 'Build',
            newName: 'Code review',
        });
        assert.deepEquals(Object.keys((await loadUiLayout(userId)).namedTabLayouts), [
            'Build',
            'Code review',
        ]);
    });

    it('removes a choice saved with an empty name', async () => {
        const userId = 'layouts-choice' satisfies string as PublicUser['id'];
        await saveLayouts(userId);
        await saveTabLayoutChoice({
            userId,
            key: 'new-review',
            name: '',
        });
        assert.deepEquals((await loadUiLayout(userId)).tabLayoutChoices, {
            'new-thread': 'Build',
        });
    });
});
