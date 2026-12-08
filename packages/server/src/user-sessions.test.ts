import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdtempSync, rmSync} from 'node:fs';
import {mkdir, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'agent-storm-key-retry-'));
process.env.AGENT_STORM_DATA_DIR = dataDir;
process.once('exit', () => {
    rmSync(dataDir, {
        recursive: true,
        force: true,
    });
});

const {jwtKeysPath, serverStateDir} = await import('./file-paths.js');
const {readRequestUser} = await import('./user-sessions.js');

describe(readRequestUser.name, () => {
    it('rereads the session key file after a failed load', async () => {
        await mkdir(serverStateDir, {
            recursive: true,
        });
        await writeFile(jwtKeysPath, '{');
        const request = {
            requestHeaders: {},
            allowRefresh: false,
        };
        await assert.throws(readRequestUser(request), {
            matchConstructor: SyntaxError,
        });

        await writeFile(
            jwtKeysPath,
            JSON.stringify({
                encryptionKey: '',
                signingKey: '',
            }),
        );
        await assert.throws(readRequestUser(request), {
            matchMessage: 'JWT encryption key is empty',
        });
    });
});
