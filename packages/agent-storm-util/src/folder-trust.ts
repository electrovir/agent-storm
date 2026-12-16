import {PromiseQueue} from '@augment-vir/common';
import {doesPathContain} from '@augment-vir/node';
import {resolve} from 'node:path';
import {defineShape, parseJsonWithShape} from 'object-shape-tester';
import {normalizePath, readFileOrUndefined} from './paths.js';
import {userDataDir} from './user-data-paths.js';
import {writeFileAtomically} from './write-file-atomically.js';

/**
 * The folders an admin trusted. Read from disk on each lookup so the server and each running plugin
 * bundle see saved trust changes.
 *
 * @category Internal
 */
export const trustedFoldersPath = resolve(userDataDir, 'trusted-folders.json');

const trustedFoldersShape = defineShape({
    folders: [
        '',
    ],
});

const trustedFoldersCache: {
    snapshot: Readonly<{contents: string; folders: ReadonlyArray<string>}> | undefined;
} = {
    snapshot: undefined,
};
const trustWrites = new PromiseQueue();

/**
 * Every folder an admin trusted, each of which also trusts every folder beneath it.
 *
 * @category Util
 */
export async function readTrustedFolders() {
    const contents = await readFileOrUndefined(trustedFoldersPath);
    if (contents == undefined) {
        trustedFoldersCache.snapshot = undefined;
        return [];
    }
    if (trustedFoldersCache.snapshot?.contents !== contents) {
        trustedFoldersCache.snapshot = {
            contents,
            folders: parseJsonWithShape(contents, trustedFoldersShape).folders,
        };
    }
    return trustedFoldersCache.snapshot.folders.slice();
}

/**
 * The trusted folder that covers `folder`: `folder` itself or its nearest trusted parent.
 * `undefined` when none does.
 *
 * @category Util
 */
export function findTrustingFolder({
    folder,
    trustedFolders,
}: Readonly<{
    folder: string;
    trustedFolders: ReadonlyArray<string>;
}>) {
    if (!trustedFolders.length) {
        return undefined;
    }
    const normalizedFolder = normalizePath(folder);
    return trustedFolders.reduce<string | undefined>((nearest, trustedFolder) => {
        if (nearest != undefined && trustedFolder.length <= nearest.length) {
            return nearest;
        }
        /** Compares the way the OS does: case-insensitively on Windows, with either separator. */
        return doesPathContain({
            potentialParentPath: trustedFolder,
            potentialChildPath: normalizedFolder,
            options: {
                allowSelf: true,
            },
        })
            ? trustedFolder
            : nearest;
    }, undefined);
}

/**
 * Whether Agent Storm may run code from `folder`: its AI threads with their hooks and MCP servers,
 * its settings files, its bots, and its Git hooks and filters.
 *
 * @category Util
 */
export async function isFolderTrusted(folder: string) {
    return !!findTrustingFolder({
        folder,
        trustedFolders: await readTrustedFolders(),
    });
}

/**
 * Same as {@link isFolderTrusted} but throws when the folder isn't trusted.
 *
 * @category Util
 */
export async function assertFolderTrusted(folder: string) {
    if (!(await isFolderTrusted(folder))) {
        throw new Error(`Trust ${folder} first. Until then, Agent Storm won't run its code.`);
    }
}

/**
 * Trusts `folder` and every folder beneath it, or forgets that. Forgetting only removes `folder`'s
 * own entry, so a trusted parent still covers it.
 *
 * @category Util
 */
export async function saveFolderTrust({
    folder,
    isTrusted,
}: Readonly<{
    folder: string;
    isTrusted: boolean;
}>) {
    const normalizedFolder = normalizePath(folder);
    await trustWrites.add(async () => {
        const otherFolders = (await readTrustedFolders()).filter(
            (trustedFolder) => trustedFolder !== normalizedFolder,
        );
        await writeFileAtomically({
            path: trustedFoldersPath,
            contents: JSON.stringify(
                {
                    folders: isTrusted
                        ? [
                              ...otherFolders,
                              normalizedFolder,
                          ]
                        : otherFolders,
                },
                undefined,
                4,
            ),
        });
    });
}
