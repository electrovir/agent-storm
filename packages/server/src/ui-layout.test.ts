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
const {changeAppLayout, loadUiLayout} = await import('./ui-layout.js');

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
