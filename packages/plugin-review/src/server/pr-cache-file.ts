import {extractErrorMessage, log} from '@augment-vir/common';
import {createCoalescedFileWriter} from 'agent-storm-util';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {
    checkValidShape,
    defineShape,
    parseJsonWithShape,
    tupleShape,
    unknownShape,
    type Shape,
} from 'object-shape-tester';

const savedFileShape = defineShape({
    entries: [
        tupleShape('', unknownShape()),
    ],
});

/**
 * Saves a PR cache's settled fetches to a file in the plugin's data folder, so the first read of
 * each PR after a server restart answers from disk instead of waiting on GitHub. `save` does
 * nothing until `load` has given it the data folder.
 */
export function createPrCacheFile<const SavedShape extends Shape, Value, Entry>({
    fileName,
    savedShape,
    cache,
    toSaved,
}: Readonly<{
    fileName: string;
    /** Each entry is checked against this on load, so one that no longer matches is dropped alone. */
    savedShape: SavedShape;
    cache: ReadonlyMap<
        string,
        Entry &
            Readonly<{
                fetching: Readonly<{
                    isSettled: boolean;
                    promise: Promise<Value>;
                }>;
            }>
    >;
    toSaved: (entry: Readonly<Entry>, value: Value) => SavedShape['runtimeType'];
}>) {
    const state: {write?: ReturnType<typeof createCoalescedFileWriter>} = {};

    async function collectSettledEntries() {
        const saved = await Promise.all(
            Array.from(
                cache,
                async ([
                    key,
                    entry,
                ]) => {
                    if (!entry.fetching.isSettled) {
                        return [];
                    }
                    try {
                        return [
                            [
                                key,
                                toSaved(entry, await entry.fetching.promise),
                            ] as const,
                        ];
                    } catch {
                        return [];
                    }
                },
            ),
        );
        return saved.flat();
    }

    return {
        /** The saved entries that still match `savedShape`. */
        async load(dataDir: string) {
            const path = join(dataDir, fileName);
            state.write = createCoalescedFileWriter({
                path,
                async readContents() {
                    return JSON.stringify({
                        entries: await collectSettledEntries(),
                    });
                },
            });
            const contents = await readFile(path, 'utf8').catch(() => '');
            try {
                return (
                    contents ? parseJsonWithShape(contents, savedFileShape).entries : []
                ).flatMap(
                    ([
                        key,
                        saved,
                    ]) => {
                        return checkValidShape(saved, savedShape)
                            ? [
                                  [
                                      key,
                                      saved,
                                  ] as const,
                              ]
                            : [];
                    },
                );
            } catch (error) {
                log.warning(`Ignoring unreadable ${fileName}: ${extractErrorMessage(error)}`);
                return [];
            }
        },
        /** Calls made while an earlier save is waiting share its write. */
        async save() {
            try {
                await state.write?.();
            } catch (error) {
                log.warning(`Failed to save ${fileName}: ${extractErrorMessage(error)}`);
            }
        },
    };
}
