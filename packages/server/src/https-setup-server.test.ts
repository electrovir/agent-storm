import {assert} from '@augment-vir/assert';
import {HttpStatus} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

/** The data folder is read when the modules load, so it's set before they're imported. */
const dataDir = mkdtempSync(join(tmpdir(), 'agent-storm-https-setup-server-'));
process.env.AGENT_STORM_DATA_DIR = dataDir;
process.once('exit', () => {
    rmSync(dataDir, {
        recursive: true,
        force: true,
    });
});
const {createHttpsSetupServer} = await import('./https-setup-server.js');

describe(createHttpsSetupServer.name, () => {
    it('answers 403 to a Host that is not loopback', async () => {
        const {server} = await createHttpsSetupServer({
            origin: 'http://localhost:41880',
        });
        try {
            const statuses = await Promise.all(
                [
                    'localhost:41880',
                    '127.0.0.1:41880',
                    '[::1]:41880',
                    'evil.example',
                ].map(async (host) => {
                    const response = await server.inject({
                        url: '/not-a-real-path',
                        headers: {
                            host,
                        },
                    });
                    return response.statusCode === HttpStatus.Forbidden;
                }),
            );

            assert.deepEquals(statuses, [
                false,
                false,
                false,
                true,
            ]);
        } finally {
            await server.close();
        }
    });
});
