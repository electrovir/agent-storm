import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {convertDuration} from 'date-vir';
import {mkdtemp, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AuthMethodKind} from '../build-api.js';
import {openAuthMethodStore} from './auth-method-store.js';

describe(openAuthMethodStore.name, () => {
    it('keeps secrets out of list and in a file only the owner can read', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'auth-method-store-test-'));
        try {
            const store = openAuthMethodStore(dir);
            const [
                first,
                second,
            ] = await Promise.all([
                store.add({
                    name: 'Work key',
                    kind: AuthMethodKind.ClaudeApiKey,
                    secret: 'sk-ant-first',
                }),
                store.add({
                    name: 'Personal plan',
                    kind: AuthMethodKind.ClaudeOauthToken,
                    secret: 'sk-ant-oat-second',
                }),
            ]);
            await store.update({
                id: first.id,
                name: 'Work API key',
                secret: undefined,
            });
            await store.remove(second.id);

            assert.deepEquals(await store.listWithSecrets(), [
                {
                    id: first.id,
                    name: 'Work API key',
                    kind: AuthMethodKind.ClaudeApiKey,
                    secret: 'sk-ant-first',
                },
            ]);
            assert.deepEquals(await store.list(), [
                {
                    id: first.id,
                    name: 'Work API key',
                    kind: AuthMethodKind.ClaudeApiKey,
                    color: undefined,
                    fallbackAuthMethodId: undefined,
                    planLimitResetsAt: undefined,
                },
            ]);
            assert.strictEquals((await stat(join(dir, 'auth-methods.json'))).mode & 0o777, 0o600);
        } finally {
            await rm(dir, {
                recursive: true,
                force: true,
            });
        }
    });

    it('falls back only to another plan token and forgets a deleted fallback', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'auth-method-store-test-'));
        try {
            const store = openAuthMethodStore(dir);
            const team = await store.add({
                name: 'Team plan',
                kind: AuthMethodKind.ClaudeOauthToken,
                secret: 'sk-ant-oat-team',
            });
            const backup = await store.add({
                name: 'Backup plan',
                kind: AuthMethodKind.ClaudeOauthToken,
                secret: 'sk-ant-oat-backup',
                fallbackAuthMethodId: team.id,
            });
            const apiKey = await store.add({
                name: 'Work key',
                kind: AuthMethodKind.ClaudeApiKey,
                secret: 'sk-ant-first',
            });
            await assert.throws(
                store.update({
                    id: team.id,
                    name: 'Team plan',
                    secret: undefined,
                    fallbackAuthMethodId: apiKey.id,
                }),
                {
                    matchMessage: 'Pick a different',
                },
            );
            await store.remove(team.id);

            assert.deepEquals(await store.list(), [
                {
                    id: backup.id,
                    name: 'Backup plan',
                    kind: AuthMethodKind.ClaudeOauthToken,
                    color: undefined,
                    fallbackAuthMethodId: undefined,
                    planLimitResetsAt: undefined,
                },
                {
                    id: apiKey.id,
                    name: 'Work key',
                    kind: AuthMethodKind.ClaudeApiKey,
                    color: undefined,
                    fallbackAuthMethodId: undefined,
                    planLimitResetsAt: undefined,
                },
            ]);
        } finally {
            await rm(dir, {
                recursive: true,
                force: true,
            });
        }
    });

    it('keeps a plan spent until it resets or gets a new token', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'auth-method-store-test-'));
        try {
            const store = openAuthMethodStore(dir);
            const team = await store.add({
                name: 'Team plan',
                kind: AuthMethodKind.ClaudeOauthToken,
                secret: 'sk-ant-oat-team',
            });
            const backup = await store.add({
                name: 'Backup plan',
                kind: AuthMethodKind.ClaudeOauthToken,
                secret: 'sk-ant-oat-backup',
            });
            const oneMinute = convertDuration(
                {
                    minutes: 1,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds;
            const resetsAt = Date.now() + oneMinute;
            await store.markPlanSpent({
                id: team.id,
                resetsAt,
            });
            await store.markPlanSpent({
                id: backup.id,
                resetsAt: Date.now() - oneMinute,
            });
            await store.update({
                id: team.id,
                name: 'Renamed team plan',
                secret: undefined,
            });
            const renamedResets = (await store.list()).map(
                ({planLimitResetsAt}) => planLimitResetsAt,
            );
            await store.update({
                id: team.id,
                name: 'Renamed team plan',
                secret: 'sk-ant-oat-new',
            });

            assert.deepEquals(
                [
                    renamedResets,
                    (await store.list()).map(({planLimitResetsAt}) => planLimitResetsAt),
                ],
                [
                    [
                        resetsAt,
                        undefined,
                    ],
                    [
                        undefined,
                        undefined,
                    ],
                ],
            );
        } finally {
            await rm(dir, {
                recursive: true,
                force: true,
            });
        }
    });

    it('refuses to save over a file that does not parse', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'auth-method-store-test-'));
        try {
            await writeFile(join(dir, 'auth-methods.json'), '{not json');
            await assert.throws(
                openAuthMethodStore(dir).add({
                    name: 'Work key',
                    kind: AuthMethodKind.ClaudeApiKey,
                    secret: 'sk-ant-first',
                }),
                {
                    matchMessage: 'Fix or delete',
                },
            );
        } finally {
            await rm(dir, {
                recursive: true,
                force: true,
            });
        }
    });
});
