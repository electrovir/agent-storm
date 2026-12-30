// cspell:word subkeys
import {type SessionStoreEntry} from '@anthropic-ai/claude-agent-sdk';
import {assert} from '@augment-vir/assert';
import {awaitedForEach, createArray} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {startPerfTrace} from 'agent-storm-util';
import {mkdtemp, readFile, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {withBuildDatabase} from '../build-database.mock.js';
import {createClaudeSessionStore, type ClaudeSessionStore} from '../claude-session-store.js';
import {createImageEntry} from '../claude-session-store.mock.js';
import {createClaudeProjectKey, restoreClaudeTranscript} from './claude-transcript.js';

function createStore(
    transcripts: Readonly<Record<string, SessionStoreEntry[]>>,
): ClaudeSessionStore {
    return {
        append() {
            return Promise.resolve();
        },
        load({subpath}) {
            return Promise.resolve(transcripts[subpath || ''] || null);
        },
        listSubkeys() {
            return Promise.resolve(Object.keys(transcripts).filter(Boolean));
        },
        loadSubagentTranscripts({subpaths}) {
            return Promise.resolve(
                new Map(
                    subpaths.map((subpath) => {
                        return [
                            subpath,
                            transcripts[subpath] || [],
                        ];
                    }),
                ),
            );
        },
    };
}

describe(createClaudeProjectKey.name, () => {
    it('replaces every non-alphanumeric character', () => {
        assert.strictEquals(
            createClaudeProjectKey('/Users/someone/repos/my.app'),
            '-Users-someone-repos-my-app',
        );
    });
    it('shortens long paths with a hash', () => {
        const key = createClaudeProjectKey(`/${'a'.repeat(300)}`);
        assert.isTrue(/^-a{199}-[a-z0-9]+$/.test(key));
    });
});

describe(restoreClaudeTranscript.name, () => {
    it('writes the session and sub-agent transcripts', async () => {
        const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-transcript-test-')));
        try {
            const projectDir = join(root, 'config', 'projects', createClaudeProjectKey(root));
            await restoreClaudeTranscript({
                sessionStore: createStore({
                    '': [
                        {
                            type: 'user',
                            uuid: 'first',
                        },
                        {
                            type: 'assistant',
                            uuid: 'second',
                        },
                    ],
                    'subagents/agent-1': [
                        {
                            type: 'user',
                            uuid: 'third',
                        },
                    ],
                }),
                sessionId: 'session-1',
                cwd: root,
                configDir: join(root, 'config'),
            });
            assert.deepEquals(
                await Promise.all([
                    readFile(join(projectDir, 'session-1.jsonl'), 'utf8'),
                    readFile(join(projectDir, 'session-1', 'subagents', 'agent-1.jsonl'), 'utf8'),
                ]),
                [
                    '{"type":"user","uuid":"first"}\n{"type":"assistant","uuid":"second"}\n',
                    '{"type":"user","uuid":"third"}\n',
                ],
            );
        } finally {
            await rm(root, {
                recursive: true,
                force: true,
            });
        }
    });

    it('restores all subagent transcripts with one batch of relation reads', async () => {
        await withBuildDatabase(async (prismaClient) => {
            const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-transcript-test-')));
            try {
                const key = {
                    projectKey: createClaudeProjectKey(root),
                    sessionId: 'session-with-agents',
                };
                const sessionStore = createClaudeSessionStore(prismaClient);
                const mainEntry = {
                    type: 'assistant',
                    uuid: 'main',
                };
                const subpaths = createArray(8, (index) => `subagents/agent-${index}`);
                const attachment = {
                    type: 'attachment',
                    uuid: 'instructions',
                    attachment: {
                        type: 'instructions',
                        content: 'Shared instructions.',
                    },
                };
                await sessionStore.append(key, [
                    attachment,
                    mainEntry,
                    createImageEntry('main-image'),
                ]);
                await awaitedForEach(subpaths, async (subpath) => {
                    await sessionStore.append(
                        {
                            ...key,
                            subpath,
                        },
                        [
                            createImageEntry(subpath),
                            attachment,
                        ],
                    );
                });
                await prismaClient.claudeTranscriptEntry.create({
                    data: {
                        sessionId: key.sessionId,
                        subpath: '../outside',
                        order: 0,
                        entry: 'Invalid JSON outside the transcript folder.',
                    },
                    select: {
                        id: true,
                    },
                });

                const configDir = join(root, 'config');
                const relationReads = await startPerfTrace(async ({spans}) => {
                    await restoreClaudeTranscript({
                        sessionStore,
                        sessionId: key.sessionId,
                        cwd: root,
                        configDir,
                    });
                    return spans
                        .map(({name}) => name)
                        .filter((name) => {
                            return /^sqlite SELECT ClaudeTranscript(?:Attachment|Image)$/.test(
                                name,
                            );
                        });
                });
                const projectDir = join(configDir, 'projects', key.projectKey);
                await awaitedForEach(subpaths, async (subpath) => {
                    const lines = await readFile(
                        join(projectDir, key.sessionId, `${subpath}.jsonl`),
                        'utf8',
                    );
                    assert.deepEquals(
                        lines
                            .trimEnd()
                            .split('\n')
                            .map((line) => JSON.parse(line)),
                        [
                            createImageEntry(subpath),
                            attachment,
                        ],
                    );
                });
                assert.deepEquals(relationReads.toSorted(), [
                    'sqlite SELECT ClaudeTranscriptAttachment',
                    'sqlite SELECT ClaudeTranscriptAttachment',
                    'sqlite SELECT ClaudeTranscriptImage',
                    'sqlite SELECT ClaudeTranscriptImage',
                ]);
            } finally {
                await rm(root, {
                    recursive: true,
                    force: true,
                });
            }
        });
    });
});
