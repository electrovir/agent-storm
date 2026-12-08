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
const {adoptOwnerlessUiLayout, changeAppLayout, loadUiLayout} = await import('./ui-layout.js');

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
