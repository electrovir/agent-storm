import {assert, assertWrap} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {openBotMemory} from './bot-memory.js';
import {createMockMemoryStorage} from './memory-storage.mock.js';
import {callMemoryTool, createMemoryInstructions, memoryInstructions} from './memory-tools.js';

describe(callMemoryTool.name, () => {
    it('runs each tool and turns failures into error results', async () => {
        const memory = await openBotMemory({
            storage: createMockMemoryStorage().storage,
        });
        const saved = await callMemoryTool({
            memory,
            name: 'save_memory',
            input: {
                title: 'Linting',
                body: 'Run `npm run lint` before pushing.',
            },
        });
        const found = await callMemoryTool({
            memory,
            name: 'search_memories',
            input: {
                query: 'lint',
            },
        });
        const deleted = await callMemoryTool({
            memory,
            name: 'delete_memory',
            input: {
                id: 'linting',
            },
        });

        assert.deepEquals(
            [
                saved,
                found,
                deleted,
            ].map((result) => JSON.parse(assertWrap.isDefined(result.content[0]).text) as unknown),
            [
                {
                    memory: {
                        id: 'linting',
                        title: 'Linting',
                        tags: [],
                        body: 'Run `npm run lint` before pushing.',
                    },
                    similar: [],
                },
                [
                    {
                        id: 'linting',
                        title: 'Linting',
                        tags: [],
                        body: 'Run `npm run lint` before pushing.',
                    },
                ],
                "Deleted 'linting'.",
            ],
        );
        assert.deepEquals(
            await callMemoryTool({
                memory,
                name: 'forget_everything',
                input: {},
            }),
            {
                isError: true,
                content: [
                    {
                        type: 'text',
                        text: "No memory tool is named 'forget_everything'.",
                    },
                ],
            },
        );
        assert.isTrue(
            (
                await callMemoryTool({
                    memory,
                    name: 'search_memories',
                    input: {},
                })
            ).isError,
        );
        await memory.close();
    });
});

describe(createMemoryInstructions.name, () => {
    it('lists memories after the instructions, saying when some are left out', () => {
        const memories = [
            {
                id: 'linting',
                title: 'Linting',
            },
        ];
        assert.deepEquals(
            [
                0,
                1,
                2,
            ].map((totalCount) => {
                return createMemoryInstructions({
                    listMostUsed() {
                        return {
                            memories: memories.slice(0, totalCount),
                            totalCount,
                        };
                    },
                }).replace(memoryInstructions, '');
            }),
            [
                '',
                '\n\nEvery memory you have, by id and title:\n- linting: Linting',
                '\n\nYour 1 most used memories, of 2, by id and title. Search finds the rest:\n- linting: Linting',
            ],
        );
    });
});
