import {createCuid2, PromiseQueue, type MaybePromise} from '@augment-vir/common';
import {mkdir, rename, rm, writeFile} from 'node:fs/promises';
import {dirname} from 'node:path';

/**
 * Same as `writeFileAndDir` from `@augment-vir/node`, but the contents are staged in a sibling temp
 * file and renamed over `path`. `rename` is atomic within one filesystem, so a concurrent reader or
 * a crash mid-write sees either the previous file or the new one, never a truncated one.
 *
 * @category Util
 */
export async function writeFileAtomically({
    path,
    contents,
    mode,
}: Readonly<{
    path: string;
    contents: string;
    /** Permission bits for a newly created file, as `writeFile`'s `mode`. */
    mode?: number | undefined;
}>) {
    await mkdir(dirname(path), {
        recursive: true,
    });
    const tempPath = `${path}.tmp.${createCuid2()}`;
    try {
        await writeFile(tempPath, contents, {
            mode,
        });
        await rename(tempPath, path);
    } catch (error) {
        await rm(tempPath, {
            force: true,
        });
        throw error;
    }
}

/**
 * Creates a function that writes the latest `readContents` result to `path` with
 * {@link writeFileAtomically}, one write at a time so an older one can't land after a newer one.
 * Calls made while a write is waiting share it, and unchanged contents aren't written again.
 *
 * @category Util
 */
export function createCoalescedFileWriter({
    path,
    readContents,
    savedContents = '',
}: Readonly<{
    path: string;
    readContents: () => MaybePromise<string>;
    /** What `path` already holds. */
    savedContents?: string | undefined;
}>) {
    const state = {
        isQueued: false,
        savedContents,
    };
    const queue = new PromiseQueue();

    return async function write() {
        if (state.isQueued) {
            return;
        }
        state.isQueued = true;
        await queue.add(async () => {
            state.isQueued = false;
            const contents = await readContents();
            if (contents !== state.savedContents) {
                await writeFileAtomically({
                    path,
                    contents,
                });
                state.savedContents = contents;
            }
        });
    };
}
