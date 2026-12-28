import {extractErrorMessage, type SelectFrom} from '@augment-vir/common';
import {assertValidShape} from 'object-shape-tester';
import {type JSONSchema, mapSchemaToShape} from 'schema-vir';
import {type BotMemory} from './bot-memory.js';

/**
 * The MCP server name a bot's AI runs list the memory tools under.
 *
 * @category Internal
 */
export const memoryMcpServerName = 'agent-storm-memory';

/**
 * What the model is told about its memory as a whole.
 *
 * @category Internal
 */
export const memoryInstructions =
    "Your long-term memory keeps what you learned in earlier runs, and it is far larger than what you can see at once, so search it instead of assuming you remember. Search it before you start work, and again whenever you meet something an earlier run may have learned about. Before you finish, save what a later run would want to know and couldn't easily find again: decisions and their reasons, how something here really works, mistakes to avoid, the user's preferences. Don't save what the repo, its history, or this run's own input already says. Keep one fact per memory, written so it makes sense without this run's context, and replace or delete memories that turn out wrong instead of adding contradicting ones.";

/** How many memories the instructions list, so a large memory can't crowd out the run's work. */
const instructionsIndexLimit = 100;

/**
 * {@link memoryInstructions}, followed by the ids and titles of the memories searches return most,
 * so a run knows what its memory holds before it searches.
 *
 * @category Internal
 */
export function createMemoryInstructions(
    memory: SelectFrom<
        BotMemory,
        {
            listMostUsed: true;
        }
    >,
) {
    const {memories, totalCount} = memory.listMostUsed(instructionsIndexLimit);
    if (!memories.length) {
        return memoryInstructions;
    }
    return [
        memoryInstructions,
        '',
        memories.length < totalCount
            ? `Your ${memories.length} most used memories, of ${totalCount}, by id and title. Search finds the rest:`
            : 'Every memory you have, by id and title:',
        ...memories.map(({id, title}) => `- ${id}: ${title}`),
    ].join('\n');
}

/**
 * The prompt of the AI run that cleans up a bot's memory.
 *
 * @category Internal
 */
export const memoryCleanupPrompt =
    "Clean up your long-term memory: nothing else needs doing in this run. Your memory's instructions list your most used memories. Search each one's title, which returns it whole along with the memories most like it. Merge memories that say the same thing by replacing one and deleting the others. Check each fact about this repo against the repo itself, then fix or delete the ones that turned out wrong or no longer apply. Make each memory make sense on its own. Save no new facts, and change nothing outside your memory.";

/** How many memories a search returns, kept small since each comes with its whole body. */
const searchLimit = 5;

/**
 * A tool the memory MCP server serves.
 *
 * @category Internal
 */
export type MemoryTool = Readonly<{
    name: string;
    description: string;
    inputSchema: Exclude<JSONSchema, boolean> & {
        type: 'object';
    };
    /** Answers the model's call. Throws when `input` doesn't match `inputSchema`. */
    run(
        params: Readonly<{
            input: unknown;
            memory: BotMemory;
        }>,
    ): Promise<unknown>;
}>;

function defineMemoryTool<const Schema extends MemoryTool['inputSchema']>({
    inputSchema,
    run,
    ...tool
}: Readonly<
    SelectFrom<
        MemoryTool,
        {
            name: true;
            description: true;
        }
    > & {
        inputSchema: Schema;
        run(
            params: Readonly<{
                input: ReturnType<typeof mapSchemaToShape<Schema>>['runtimeType'];
                memory: BotMemory;
            }>,
        ): Promise<unknown>;
    }
>): MemoryTool {
    const inputShape = mapSchemaToShape(inputSchema);
    return {
        ...tool,
        inputSchema,
        async run({input, memory}) {
            assertValidShape(input, inputShape);
            return await run({
                input,
                memory,
            });
        },
    };
}

/**
 * Every tool the memory MCP server serves.
 *
 * @category Internal
 */
export const memoryTools: ReadonlyArray<MemoryTool> = [
    defineMemoryTool({
        name: 'search_memories',
        description: `Searches your long-term memory and returns up to ${searchLimit} whole memories whose title, tags, or body best match the query, best match first. Any one of the query's words can match, and word forms match each other, so "deploys" finds "deploying". Search again with other words when the first search misses.`,
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            required: [
                'query',
            ],
            properties: {
                query: {
                    type: 'string',
                    description: 'Words to look for.',
                },
            },
        },
        async run({input, memory}) {
            return await memory.search({
                query: input.query,
                limit: searchLimit,
            });
        },
    }),
    defineMemoryTool({
        name: 'save_memory',
        description:
            "Saves one memory for your later runs. Leave out `id` to add a new memory, or pass an existing memory's id to replace it. Returns the saved memory's id and the memories most like it: when one of those covers the same fact, merge the two by replacing one and deleting the other.",
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            required: [
                'title',
                'body',
            ],
            properties: {
                id: {
                    type: 'string',
                    description: 'The id of the memory to replace.',
                },
                title: {
                    type: 'string',
                    description: 'A short summary. Search matches it most strongly.',
                },
                body: {
                    type: 'string',
                    description: 'The memory itself, in Markdown.',
                },
                tags: {
                    type: 'array',
                    items: {
                        type: 'string',
                    },
                    description: 'Words to find the memory by beyond those in its title and body.',
                },
            },
        },
        async run({input, memory}) {
            return await memory.save(input);
        },
    }),
    defineMemoryTool({
        name: 'delete_memory',
        description: 'Deletes a memory that turned out wrong or is no longer useful.',
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            required: [
                'id',
            ],
            properties: {
                id: {
                    type: 'string',
                },
            },
        },
        async run({input, memory}) {
            await memory.remove(input.id);
            return `Deleted '${input.id}'.`;
        },
    }),
];

/**
 * Runs the memory tool named `name` as an MCP `tools/call` result, turning errors into error
 * results the model can read.
 *
 * @category Internal
 */
export async function callMemoryTool({
    name,
    input,
    memory,
}: Readonly<{
    name: string;
    input: unknown;
    memory: BotMemory;
}>) {
    try {
        const tool = memoryTools.find((entry) => entry.name === name);
        if (!tool) {
            throw new Error(`No memory tool is named '${name}'.`);
        }
        return {
            content: [
                {
                    type: 'text' as const,
                    text: JSON.stringify(
                        await tool.run({
                            input,
                            memory,
                        }),
                        undefined,
                        4,
                    ),
                },
            ],
        };
    } catch (error) {
        return {
            isError: true,
            content: [
                {
                    type: 'text' as const,
                    text: extractErrorMessage(error),
                },
            ],
        };
    }
}
