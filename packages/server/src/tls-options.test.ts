// cspell:words keyout
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {execFile} from 'node:child_process';
import {copyFile, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {loadTlsOptions} from './tls-options.js';

const execFileAsync = promisify(execFile);

/** Writes a self-signed `<name>.crt` and `<name>.key` pair to `folder` with `openssl`. */
async function writeCertificatePair({folder, name}: Readonly<{folder: string; name: string}>) {
    await execFileAsync('openssl', [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        join(folder, `${name}.key`),
        '-out',
        join(folder, `${name}.crt`),
        '-subj',
        '/CN=agent-storm-test',
        '-days',
        '1',
    ]);
}

async function withTempFolder(callback: (folder: string) => Promise<void>) {
    const folder = await mkdtemp(join(tmpdir(), 'agent-storm-tls-'));
    try {
        await callback(folder);
    } finally {
        await rm(folder, {
            recursive: true,
            force: true,
        });
    }
}

describe(loadTlsOptions.name, () => {
    it('rejects a missing certificate', async () => {
        await withTempFolder(async (folder) => {
            await assert.throws(loadTlsOptions(join(folder, 'missing.crt')), {
                matchMessage: 'ENOENT',
            });
        });
    });
    it('loads a certificate with its own key', async () => {
        await withTempFolder(async (folder) => {
            await writeCertificatePair({
                folder,
                name: 'agent-storm',
            });

            const options = await loadTlsOptions(join(folder, 'agent-storm.crt'));

            assert.deepEquals(options, {
                cert: await readFile(join(folder, 'agent-storm.crt')),
                key: await readFile(join(folder, 'agent-storm.key')),
            });
        });
    });
    it("rejects another certificate's key", async () => {
        await withTempFolder(async (folder) => {
            await writeCertificatePair({
                folder,
                name: 'agent-storm',
            });
            await writeCertificatePair({
                folder,
                name: 'other',
            });
            await copyFile(join(folder, 'other.key'), join(folder, 'agent-storm.key'));

            await assert.throws(loadTlsOptions(join(folder, 'agent-storm.crt')), {
                matchMessage: "isn't the key for",
            });
        });
    });
});
