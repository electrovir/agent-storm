import {assert} from '@augment-vir/assert';
import {selectFrom} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mock} from 'node:test';
import linearServer from './linear-server.js';

describe('writePreferences', () => {
    it('keeps the API key and the preferences it was not given', async () => {
        const dataDir = await mkdtemp(join(tmpdir(), 'agent-storm-linear-'));
        const configPath = join(dataDir, 'linear-config.json');
        /** A config saved before sidebar folding has no `collapsedSidebarKeys`. */
        await writeFile(
            configPath,
            JSON.stringify({
                apiKey: 'fake-key',
                priorityViewIds: [
                    'view1',
                ],
                isFavoritesOnly: false,
            }),
        );
        /** The answer to the call also reads the connection from Linear. */
        const fetchMock = mock.method(globalThis, 'fetch', () => {
            return Promise.resolve(
                new Response('Unauthorized', {
                    status: 401,
                }),
            );
        });
        try {
            const server = await linearServer.start({
                dataDir,
            } satisfies Partial<Parameters<typeof linearServer.start>[0]> as Parameters<
                typeof linearServer.start
            >[0]);
            await server.calls.writePreferences({
                isFavoritesOnly: true,
            });

            const saved: Record<string, unknown> & {
                accounts: ReadonlyArray<Record<string, unknown>>;
            } = JSON.parse(await readFile(configPath, 'utf8'));
            assert.deepEquals(
                {
                    isFavoritesOnly: saved.isFavoritesOnly,
                    collapsedSidebarKeys: saved.collapsedSidebarKeys,
                    accounts: saved.accounts.map((account) => {
                        return selectFrom(account, {
                            apiKey: true,
                            priorityViewIds: true,
                        });
                    }),
                },
                {
                    accounts: [
                        {
                            apiKey: 'fake-key',
                            priorityViewIds: [
                                'view1',
                            ],
                        },
                    ],
                    isFavoritesOnly: true,
                    collapsedSidebarKeys: [],
                },
            );
        } finally {
            fetchMock.mock.restore();
            await rm(dataDir, {
                recursive: true,
                force: true,
            });
        }
    });
});
