import {type MemoryStorage} from './memory-storage.js';

/** A {@link MemoryStorage} kept in a `Map`, which records every file it reads. */
export function createMockMemoryStorage() {
    const files = new Map<
        string,
        {
            contents: Uint8Array;
            version: string;
        }
    >();
    const reads: string[] = [];
    const versionCounter = {
        count: 0,
    };
    const storage: MemoryStorage = {
        list() {
            return Promise.resolve(
                [
                    ...files,
                ].map(
                    ([
                        name,
                        file,
                    ]) => {
                        return {
                            name,
                            version: file.version,
                        };
                    },
                ),
            );
        },
        read(name) {
            reads.push(name);
            return Promise.resolve(files.get(name)?.contents);
        },
        write(name, contents) {
            versionCounter.count++;
            const version = `v${versionCounter.count}`;
            files.set(name, {
                contents: new Uint8Array(contents),
                version,
            });
            return Promise.resolve(version);
        },
        remove(name) {
            files.delete(name);
            return Promise.resolve();
        },
    };
    return {
        storage,
        files,
        reads,
    };
}
