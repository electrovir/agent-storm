import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

/** The data folder is read when the modules load, so it's set before they're imported. */
const dataDir = mkdtempSync(join(tmpdir(), 'agent-storm-https-setup-'));
process.env.AGENT_STORM_DATA_DIR = dataDir;
process.once('exit', () => {
    rmSync(dataDir, {
        recursive: true,
        force: true,
    });
});
const {createLeafCertificate} = await import('./https-setup.js');

describe(createLeafCertificate.name, () => {
    const password = 'a long enough password';

    it('rejects hosts that could add lines to an OpenSSL config', async () => {
        await Promise.all(
            [
                'localhost\nsubjectAltName=DNS:evil.example',
                'two words',
                'a=b',
                'a'.repeat(254),
            ].map(async (host) => {
                await assert.throws(
                    createLeafCertificate({
                        password,
                        hosts: [host],
                    }),
                    {
                        matchMessage: "isn't a host name or IP address",
                    },
                );
            }),
        );
    });
    it('rejects an empty host list', async () => {
        await assert.throws(
            createLeafCertificate({
                password,
                hosts: [
                    '',
                    ' ',
                ],
            }),
            {
                matchMessage: 'Add at least one host.',
            },
        );
    });
});
