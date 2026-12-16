import {randomUUID} from 'node:crypto';
import {mkdir, readdir, readFile, rename, rm, stat, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

/**
 * Where a bot's memory files live, such as a local folder or an S3 prefix. Every name is a flat
 * file name, never a path. Give each bot its own storage: bots never share memories.
 *
 * @category Main
 */
export type MemoryStorage = Readonly<{
    /**
     * Every stored file, with a version that changes whenever the file's contents change, such as
     * an S3 ETag.
     */
    list(): Promise<
        {
            name: string;
            version: string;
        }[]
    >;
    /** `undefined` when no file has that name. */
    read(name: string): Promise<Uint8Array | undefined>;
    /** @returns The written file's version, the same one `list` gives it. */
    write(name: string, contents: Readonly<Uint8Array>): Promise<string>;
    /** Does nothing when no file has that name. */
    remove(name: string): Promise<void>;
}>;

function isMissingFileError(error: unknown) {
    return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

/**
 * Keeps a bot's memory files in a local folder, which is created when first written to.
 *
 * @category Main
 */
export function createFolderMemoryStorage(folderPath: string): MemoryStorage {
    /** Fractional milliseconds, so two writes in the same millisecond still differ by size. */
    async function readVersion(name: string) {
        const stats = await stat(join(folderPath, name));
        return `${stats.mtimeMs}:${stats.size}`;
    }

    return {
        async list() {
            try {
                const entries = await readdir(folderPath, {
                    withFileTypes: true,
                });
                return await Promise.all(
                    entries
                        .filter((entry) => entry.isFile())
                        .map(async (entry) => {
                            return {
                                name: entry.name,
                                version: await readVersion(entry.name),
                            };
                        }),
                );
            } catch (error) {
                if (isMissingFileError(error)) {
                    return [];
                }
                throw error;
            }
        },
        async read(name) {
            try {
                return await readFile(join(folderPath, name));
            } catch (error) {
                if (isMissingFileError(error)) {
                    return undefined;
                }
                throw error;
            }
        },
        async write(name, contents) {
            await mkdir(folderPath, {
                recursive: true,
            });
            /**
             * Renaming a finished temp file over the target means a crash never leaves a
             * half-written memory file or index behind. A temp file left by a crash is never read
             * as a memory, because its name no longer ends in the memory file extension.
             */
            const tempPath = join(folderPath, `${name}.${randomUUID()}.tmp`);
            await writeFile(tempPath, contents);
            await rename(tempPath, join(folderPath, name));
            return await readVersion(name);
        },
        async remove(name) {
            await rm(join(folderPath, name), {
                force: true,
            });
        },
    };
}
