import {type PublicUser} from '@agent-storm/common';
import {awaitedForEach, createCuid2, extractErrorMessage, log} from '@augment-vir/common';
import {createPrivateUserDataDir, writeFileAtomically} from 'agent-storm-util';
import {readdir, readFile, rm} from 'node:fs/promises';
import {isAbsolute, join} from 'node:path';
import {pendingReposDir} from './file-paths.js';
import {addRepo} from './folder-activity.js';

/** Only the server has the latest activity, including keystrokes still waiting to be saved. */
export async function queueRepo(path: string) {
    await createPrivateUserDataDir();
    await writeFileAtomically({
        path: join(pendingReposDir, `${createCuid2()}.repo`),
        contents: path,
    });
}

export async function processPendingRepos(findOwner: () => Promise<PublicUser | undefined>) {
    const files = (await readdir(pendingReposDir).catch(() => [])).filter((file) => {
        return file.endsWith('.repo');
    });
    if (!files.length) {
        return;
    }
    const user = await findOwner();
    if (!user) {
        return;
    }
    await awaitedForEach(files, async (file) => {
        const request = join(pendingReposDir, file);
        try {
            const path = await readFile(request, 'utf8');
            if (isAbsolute(path)) {
                await addRepo(path, user);
            }
            await rm(request);
        } catch (error) {
            log.warning(`Failed to add a queued repo: ${extractErrorMessage(error)}`);
        }
    });
}
