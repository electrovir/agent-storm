import {extractErrorMessage, log, wrapInTry} from '@augment-vir/common';
import {createCoalescedFileWriter} from 'agent-storm-util';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {defineShape, parseJsonWithShape} from 'object-shape-tester';
import {
    composerCommandShape,
    providerModelShape,
    type ComposerCommand,
    type ProviderModel,
} from '../build-api.js';

const storedListingsShape = defineShape({
    models: [
        {
            key: '',
            models: [
                providerModelShape,
            ],
        },
    ],
    commands: [
        {
            key: '',
            commands: [
                composerCommandShape,
            ],
        },
    ],
});

async function readStoredListings(filePath: string) {
    /** A missing or unreadable file means nothing was listed yet. */
    const contents = await readFile(filePath, 'utf8').catch(() => '');
    return (
        wrapInTry(() => parseJsonWithShape(contents, storedListingsShape), {
            fallbackValue: undefined,
        }) || {
            models: [],
            commands: [],
        }
    );
}

/**
 * Each provider's models for each auth method and each folder's commands as last listed, kept in
 * `dataDir` so the settings and composer show them right after a restart while a fresh listing runs
 * (listing starts a provider CLI, which takes seconds).
 */
export async function openListingCache(dataDir: string) {
    const filePath = join(dataDir, 'listing-cache.json');
    const stored = await readStoredListings(filePath);
    const models = new Map(
        stored.models.map((entry) => {
            return [
                entry.key,
                entry.models,
            ];
        }),
    );
    const commands = new Map(
        stored.commands.map((entry) => {
            return [
                entry.key,
                entry.commands,
            ];
        }),
    );
    const write = createCoalescedFileWriter({
        path: filePath,
        savedContents: JSON.stringify(stored),
        readContents() {
            return JSON.stringify({
                models: [
                    ...models,
                ].map(
                    ([
                        key,
                        keyModels,
                    ]) => {
                        return {
                            key,
                            models: keyModels,
                        };
                    },
                ),
                commands: [
                    ...commands,
                ].map(
                    ([
                        key,
                        keyCommands,
                    ]) => {
                        return {
                            key,
                            commands: keyCommands,
                        };
                    },
                ),
            } satisfies typeof storedListingsShape.runtimeType);
        },
    });
    async function save() {
        try {
            await write();
        } catch (error) {
            log.warning(`Saving the model and command lists failed: ${extractErrorMessage(error)}`);
        }
    }
    return {
        /** `key` is `provider:authMethodId`, with an empty id for the server's own login. */
        readModels(key: string) {
            return models.get(key);
        },
        saveModels(key: string, keyModels: ProviderModel[]) {
            models.set(key, keyModels);
            void save();
        },
        /** `key` is `provider:folder`. */
        readCommands(key: string) {
            return commands.get(key);
        },
        saveCommands(key: string, keyCommands: ComposerCommand[]) {
            commands.set(key, keyCommands);
            void save();
        },
    };
}
