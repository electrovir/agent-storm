import {wrapInTry} from '@augment-vir/common';
import {doesPathContain} from '@augment-vir/node';
import {hasErrorCode} from 'agent-storm-util';
import {readdir, stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';

/** Errors that mean the typed folder doesn't exist or isn't readable, which the menu shows as empty. */
const unreadableFolderCodes = [
    'ENOENT',
    'ENOTDIR',
    'EACCES',
    'EPERM',
];

function resolveHome(path: string) {
    return path.replace(/^~(?=\/|$)/, homedir());
}

/**
 * The files and folders in `folder`, resolved from `cwd` the way a shell resolves a path: relative
 * unless absolute, with a leading `~` as the home folder. Empty when the folder doesn't exist,
 * can't be read, or is outside both `cwd` and `rootFolder`. Symlinks don't count as leaving a
 * folder: only the typed path is checked.
 */
export async function readPathEntries({
    cwd,
    folder,
    rootFolder,
}: Readonly<{
    cwd: string;
    folder: string;
    /** Takes a leading `~` like `folder` does. */
    rootFolder: string;
}>) {
    const folderPath = resolve(cwd, resolveHome(folder));
    if (
        ![
            cwd,
            resolveHome(rootFolder),
        ].some((allowedFolder) => {
            return doesPathContain({
                potentialChildPath: folderPath,
                potentialParentPath: resolve(allowedFolder),
                options: {
                    allowSelf: true,
                },
            });
        })
    ) {
        return [];
    }
    try {
        const entries = await readdir(folderPath, {
            withFileTypes: true,
        });
        return await Promise.all(
            entries.map(async (entry) => {
                return {
                    name: entry.name,
                    isFolder:
                        entry.isDirectory() ||
                        (entry.isSymbolicLink() &&
                            (await wrapInTry(
                                async () => {
                                    return (await stat(join(folderPath, entry.name))).isDirectory();
                                },
                                {
                                    fallbackValue: false,
                                },
                            ))),
                };
            }),
        );
    } catch (error) {
        if (unreadableFolderCodes.some((code) => hasErrorCode(error, code))) {
            return [];
        }
        throw error;
    }
}
