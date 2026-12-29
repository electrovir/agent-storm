import {assert} from '@augment-vir/assert';
import {currentOperatingSystem, OperatingSystem} from '@augment-vir/node';
import {describe, it} from '@augment-vir/test';
import {mkdtempSync, rmSync} from 'node:fs';
import {chmod, mkdir, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const parentDir = mkdtempSync(join(tmpdir(), 'agent-storm-user-data-'));
const dataDir = join(parentDir, 'data');
/** The data folder is read when the module loads, so it's set before it's imported. */
process.env.AGENT_STORM_DATA_DIR = dataDir;
process.once('exit', () => {
    rmSync(parentDir, {
        recursive: true,
        force: true,
    });
});
const {createPrivateUserDataDir} = await import('./user-data-paths.js');

async function readMode() {
    return (await stat(dataDir)).mode & 0o777;
}

/** Windows has no POSIX folder modes: `chmod` only toggles read-only there. */
const itWithFolderModes = (
    {
        [OperatingSystem.Mac]: it,
        [OperatingSystem.Linux]: it,
        [OperatingSystem.Windows]: it.skip,
    } satisfies Record<OperatingSystem, typeof it.skip>
)[currentOperatingSystem];

describe(createPrivateUserDataDir.name, () => {
    itWithFolderModes('creates a missing data folder private to the user', async () => {
        await rm(dataDir, {
            recursive: true,
            force: true,
        });
        await createPrivateUserDataDir();
        assert.strictEquals(await readMode(), 0o700);
    });

    itWithFolderModes(
        'tightens a data folder an earlier version made with a looser mode',
        async () => {
            await mkdir(dataDir, {
                recursive: true,
            });
            await chmod(dataDir, 0o755);
            await createPrivateUserDataDir();
            assert.strictEquals(await readMode(), 0o700);
        },
    );
});
