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
const {changeAppLayout, loadUiLayout, saveNamedTabLayout, saveTabLayoutChoice} = await import(
    './ui-layout.js'
);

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

    it('saves a named layout, and deleting it removes every choice of it', async () => {
        await saveNamedTabLayout({
            name: 'Build',
            layout,
        });
        await saveNamedTabLayout({
            name: 'Review',
            layout,
        });
        await saveTabLayoutChoice({
            key: 'new-thread',
            name: 'Build',
        });
        await saveTabLayoutChoice({
            key: 'new-review',
            name: 'Review',
        });
        assert.deepEquals((await loadUiLayout()).namedTabLayouts, {
            Build: layout,
            Review: layout,
        });

        await saveNamedTabLayout({
            name: 'Build',
        });
        const loaded = await loadUiLayout();
        assert.deepEquals(Object.keys(loaded.namedTabLayouts), [
            'Review',
        ]);
        assert.deepEquals(loaded.tabLayoutChoices, {
            'new-review': 'Review',
        });
    });

    it('removes a choice saved with an empty name', async () => {
        await saveTabLayoutChoice({
            key: 'new-review',
            name: '',
        });
        assert.deepEquals((await loadUiLayout()).tabLayoutChoices, {});
    });
});
