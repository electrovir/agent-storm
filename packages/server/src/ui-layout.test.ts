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
const {changeAppLayout, loadUiLayout, saveDefaultTabLayout} = await import('./ui-layout.js');

describe(loadUiLayout.name, () => {
    it('loads the layout a save made while another load was reading', async () => {
        const concurrentLoads = Promise.all([
            loadUiLayout(),
            loadUiLayout(),
        ]);
        await changeAppLayout(() => {
            return {
                mainTabOrder: [
                    'saved-tab',
                ],
            };
        });
        await concurrentLoads;
        assert.deepEquals((await loadUiLayout()).mainTabOrder, [
            'saved-tab',
        ]);
    });
});

describe(saveDefaultTabLayout.name, () => {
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

    it('saves a default tab layout and removes it again', async () => {
        await saveDefaultTabLayout({
            key: 'new-thread',
            layout,
        });
        assert.deepEquals((await loadUiLayout()).defaultTabLayouts, {
            'new-thread': layout,
        });

        await saveDefaultTabLayout({
            key: 'new-thread',
        });
        assert.deepEquals((await loadUiLayout()).defaultTabLayouts, {});
    });
});
