import {createKeyedSingleFlight} from '@agent-storm/common';
import {doesPathContain} from '@augment-vir/node';
import {hasErrorCode} from 'agent-storm-util';
import {readdir, stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {type ComposerPathEntry} from '../build-api.js';

/** Errors that mean the typed folder doesn't exist or isn't readable, which the menu shows as empty. */
const unreadableFolderCodes = [
    'ENOENT',
    'ENOTDIR',
    'EACCES',
    'EPERM',
];

const pathReads = createKeyedSingleFlight<string, ComposerPathEntry[]>();

function resolveHome(path: string) {
    return path.replace(/^~(?=\/|$)/, homedir);
}

/**
 * The files and folders in `folder`, resolved from `cwd` the way a shell resolves a path: relative
 * unless absolute, with a leading `~` as the home folder. Empty when the folder doesn't exist,
 * can't be read, or is outside every one of `allowedFolders`. Symlinks don't count as leaving a
 * folder: only the typed path is checked.
 */
export async function readPathEntries({
    cwd,
    folder,
    allowedFolders,
}: Readonly<{
    cwd: string;
    folder: string;
    /** Each takes a leading `~` like `folder` does. */
    allowedFolders: ReadonlyArray<string>;
}>) {
    const folderPath = resolve(cwd, resolveHome(folder));
    if (
        !allowedFolders.some((allowedFolder) => {
            return doesPathContain({
                potentialChildPath: folderPath,
                potentialParentPath: resolve(resolveHome(allowedFolder)),
                options: {
                    allowSelf: true,
                },
            });
        })
    ) {
        return [];
    }

    return await pathReads.run(folderPath, () => readDirectoryEntries(folderPath));
}

async function readDirectoryEntries(folderPath: string) {
    try {
        const entries = await readdir(folderPath, {
            withFileTypes: true,
        });
        const listed: ComposerPathEntry[] = [];
        const pendingLinks: Promise<void>[] = [];
        entries.forEach((entry, index) => {
            listed.push({
                name: entry.name,
                isFolder: entry.isDirectory(),
            });
            if (entry.isSymbolicLink()) {
                pendingLinks.push(
                    stat(join(folderPath, entry.name)).then(
                        (target) => {
                            listed[index] = {
                                name: entry.name,
                                isFolder: target.isDirectory(),
                            };
                        },
                        () => undefined,
                    ),
                );
            }
        });
        if (pendingLinks.length) {
            await Promise.all(pendingLinks);
        }
        return listed;
    } catch (error) {
        if (unreadableFolderCodes.some((code) => hasErrorCode(error, code))) {
            return [];
        }
        throw error;
    }
}
