import {assert} from '@augment-vir/assert';
import {currentOperatingSystem, OperatingSystem} from '@augment-vir/node';
import {assertWrapTestContext, describe, it, TestEnv} from '@augment-vir/test';
import {convertDuration} from 'date-vir';
import {mkdtemp, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AuthMethodKind, AuthScope} from '../build-api.js';
import {findLoginAuthMethod} from '../util/auth-default-settings.js';
import {openAuthMethodStore} from './auth-method-store.js';

/** Windows files have no POSIX permission bits: Node reports every writable file as `0o666`. */
const expectedOwnerOnlyMode = {
    [OperatingSystem.Mac]: 0o600,
    [OperatingSystem.Linux]: 0o600,
    [OperatingSystem.Windows]: 0o666,
}[currentOperatingSystem];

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
                    kind: AuthMethodKind.ClaudePlan,
                    secret: '/plans/second',
                }),
            ]);
            await store.update({
                id: first.id,
                name: 'Work API key',
                secret: undefined,
                allowsRestrictedData: true,
            });
            await store.remove(second.id);

            assert.deepEquals(await store.listWithSecrets(), [
                {
                    id: first.id,
                    name: 'Work API key',
                    kind: AuthMethodKind.ClaudeApiKey,
                    secret: 'sk-ant-first',
                    allowsRestrictedData: true,
                },
            ]);
            assert.deepEquals(await store.list(), [
                {
                    id: first.id,
                    name: 'Work API key',
                    kind: AuthMethodKind.ClaudeApiKey,
                    color: undefined,
                    fallbackAuthMethodId: undefined,
                    scopes: undefined,
                    isDisabled: undefined,
                    planLimitResetsAt: undefined,
                    customProviderId: undefined,
                    allowsRestrictedData: true,
                    isLoginRefused: undefined,
                },
            ]);
            assert.strictEquals(
                (await stat(join(dir, 'auth-methods.json'))).mode & 0o777,
                expectedOwnerOnlyMode,
            );
        } finally {
            await rm(dir, {
                recursive: true,
                force: true,
            });
        }
    });

    it('flags a refused login until its secret is replaced', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'auth-method-store-test-'));
        try {
            const store = openAuthMethodStore(dir);
            const plan = await store.add({
                name: 'Personal plan',
                kind: AuthMethodKind.ClaudePlan,
                secret: '/plans/old',
            });

            assert.isFalse(
                await store.setIsLoginRefused({
                    authMethod: {
                        id: plan.id,
                        secret: '/plans/other',
                    },
                    isLoginRefused: true,
                }),
            );
            assert.isTrue(
                await store.setIsLoginRefused({
                    authMethod: {
                        id: plan.id,
                        secret: '/plans/old',
                    },
                    isLoginRefused: true,
                }),
            );
            assert.isTrue((await store.list())[0]?.isLoginRefused);

            await store.update({
                id: plan.id,
                name: 'Personal plan',
                secret: '/plans/new',
            });

            assert.isUndefined((await store.list())[0]?.isLoginRefused);
        } finally {
            await rm(dir, {
                recursive: true,
                force: true,
            });
        }
    });

    it('lists methods by name, however they were added or renamed', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'auth-method-store-test-'));
        try {
            const store = openAuthMethodStore(dir);
            const work = await store.add({
                name: 'Work key',
                kind: AuthMethodKind.ClaudeApiKey,
                secret: 'sk-ant-work',
            });
            await store.add({
                name: 'Personal plan',
                kind: AuthMethodKind.ClaudePlan,
                secret: '/plans/personal',
            });
            await store.add({
                name: 'Backup key',
                kind: AuthMethodKind.ClaudeApiKey,
                secret: 'sk-ant-backup',
            });
            await store.update({
                id: work.id,
                name: 'Alpha key',
                secret: undefined,
            });

            assert.deepEquals(
                (await store.list()).map(({name}) => name),
                [
                    'Alpha key',
                    'Backup key',
                    'Personal plan',
                ],
            );
        } finally {
            await rm(dir, {
                recursive: true,
                force: true,
            });
        }
    });

    it('keeps fallbacks within the provider and removes them when permission is revoked', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'auth-method-store-test-'));
        try {
            const store = openAuthMethodStore(dir);
            const key = await store.add({
                name: 'Backup',
                kind: AuthMethodKind.CodexApiKey,
                secret: 'backup',
                allowsRestrictedData: true,
            });
            const plan = {
                name: 'Team',
                kind: AuthMethodKind.CodexPlan,
                secret: 'team',
                allowsRestrictedData: true,
                fallbackAuthMethodId: key.id,
            };
            const saved = await store.add(plan);
            await store.update({
                id: key.id,
                name: 'Work',
                secret: undefined,
                allowsRestrictedData: false,
            });
            assert.isUndefined((await store.findWithSecret(saved.id))?.fallbackAuthMethodId);
            await assert.throws(store.add(plan), {
                matchMessage: 'Pick a different',
            });
            await assert.throws(
                store.update({
                    ...plan,
                    id: saved.id,
                }),
                {
                    matchMessage: 'Pick a different',
                },
            );
            await store.update({
                ...plan,
                id: saved.id,
                allowsRestrictedData: false,
                name: 'Zebra',
            });
            assert.deepEquals(
                (await store.list()).map(({id}) => id),
                [
                    key.id,
                    saved.id,
                ],
            );
            const custom = {
                kind: AuthMethodKind.CustomApiKey,
                customProviderId: 'first',
                name: 'Custom',
                secret: 'custom',
            };
            const fallback = await store.add(custom);
            await store.add({
                ...custom,
                name: 'Other',
                secret: 'other',
                fallbackAuthMethodId: fallback.id,
            });
            await assert.throws(
                store.add({
                    ...custom,
                    customProviderId: 'second',
                    fallbackAuthMethodId: fallback.id,
                }),
                {
                    matchMessage: 'Pick a different',
                },
            );
        } finally {
            await rm(dir, {
                recursive: true,
                force: true,
            });
        }
    });

    it('rejects a different provider and forgets a deleted fallback', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'auth-method-store-test-'));
        try {
            const store = openAuthMethodStore(dir);
            const apiKey = await store.add({
                name: 'Work key',
                kind: AuthMethodKind.ClaudeApiKey,
                secret: 'sk-ant-first',
            });
            const team = await store.add({
                name: 'Team plan',
                kind: AuthMethodKind.ClaudePlan,
                secret: '/plans/team',
                fallbackAuthMethodId: apiKey.id,
            });
            const backup = await store.add({
                name: 'Backup plan',
                kind: AuthMethodKind.ClaudePlan,
                secret: '/plans/backup',
                fallbackAuthMethodId: team.id,
            });
            const codexKey = await store.add({
                name: 'Codex key',
                kind: AuthMethodKind.CodexApiKey,
                secret: 'sk-codex',
            });
            await assert.throws(
                store.update({
                    id: team.id,
                    name: 'Team plan',
                    secret: undefined,
                    fallbackAuthMethodId: codexKey.id,
                }),
                {
                    matchMessage: 'Pick a different',
                },
            );
            assert.strictEquals(
                (await store.list()).find(({id}) => id === team.id)?.fallbackAuthMethodId,
                apiKey.id,
            );
            await store.remove(team.id);

            assert.deepEquals(
                (await store.list()).map(({id, fallbackAuthMethodId}) => {
                    return {
                        id,
                        fallbackAuthMethodId,
                    };
                }),
                [
                    {
                        id: backup.id,
                        fallbackAuthMethodId: undefined,
                    },
                    {
                        id: codexKey.id,
                        fallbackAuthMethodId: undefined,
                    },
                    {
                        id: apiKey.id,
                        fallbackAuthMethodId: undefined,
                    },
                ],
            );
        } finally {
            await rm(dir, {
                recursive: true,
                force: true,
            });
        }
    });

    it('keeps a plan spent until it resets or gets a new login', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'auth-method-store-test-'));
        try {
            const store = openAuthMethodStore(dir);
            const teamSecret = 'fixture-team-plan';
            const backupSecret = 'fixture-backup-plan';
            const team = await store.add({
                name: 'Team plan',
                kind: AuthMethodKind.ClaudePlan,
                secret: teamSecret,
            });
            const backup = await store.add({
                name: 'Backup plan',
                kind: AuthMethodKind.ClaudePlan,
                secret: backupSecret,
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
            await store.setPlanLimitResetsAt({
                authMethod: {
                    id: team.id,
                    secret: teamSecret,
                },
                resetsAt,
            });
            await store.setPlanLimitResetsAt({
                authMethod: {
                    id: backup.id,
                    secret: backupSecret,
                },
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
                secret: '/plans/new',
            });

            assert.deepEquals(
                [
                    renamedResets,
                    (await store.list()).map(({planLimitResetsAt}) => planLimitResetsAt),
                ],
                [
                    [
                        undefined,
                        resetsAt,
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

    it('keeps chats on the fallback until the reported reset even after a restart', async (context) => {
        const {mock} = assertWrapTestContext(context, TestEnv.Node);
        mock.timers.enable({
            apis: [
                'Date',
            ],
            now: Date.UTC(2026, 11, 18, 7),
        });
        const dir = await mkdtemp(join(tmpdir(), 'auth-method-store-test-'));
        try {
            const store = openAuthMethodStore(dir);
            const backup = await store.add({
                name: 'Backup',
                kind: AuthMethodKind.CodexPlan,
                secret: 'fixture-backup-plan',
            });
            const secret = 'fixture-main-plan';
            const {id} = await store.add({
                name: 'Main',
                kind: AuthMethodKind.CodexPlan,
                secret,
                fallbackAuthMethodId: backup.id,
            });
            const authMethod = {
                id,
                secret,
            };
            const resetsAt = Date.UTC(2026, 11, 22, 10, 35, 33);
            await store.setPlanLimitResetsAt({
                authMethod,
                resetsAt,
            });
            await store.setPlanLimitResetsAt({
                authMethod,
                resetsAt: Date.UTC(2026, 11, 18, 8),
                isEstimate: true,
            });

            const authMethods = await openAuthMethodStore(dir).listWithSecrets();
            function loginAt(time: number) {
                mock.timers.setTime(time);
                return findLoginAuthMethod({
                    candidateIds: [
                        id,
                    ],
                    authMethods,
                })?.id;
            }
            assert.deepEquals(
                [
                    loginAt(resetsAt - 1),
                    loginAt(resetsAt),
                ],
                [
                    backup.id,
                    id,
                ],
            );
        } finally {
            await rm(dir, {
                recursive: true,
                force: true,
            });
        }
    });

    it('keeps the saved file when the current login reports the same reset time', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'auth-method-store-test-'));
        try {
            const store = openAuthMethodStore(dir);
            const secret = 'fixture-team-plan';
            const {id} = await store.add({
                name: 'Team plan',
                kind: AuthMethodKind.ClaudePlan,
                secret,
            });
            const report = {
                authMethod: {
                    id,
                    secret,
                },
                resetsAt: Date.UTC(2026, 0, 1),
            };
            await store.setPlanLimitResetsAt(report);
            const filePath = join(dir, 'auth-methods.json');
            const {ino} = await stat(filePath);

            const isCurrentLogin = await store.setPlanLimitResetsAt(report);
            assert.deepEquals(
                {
                    isCurrentLogin,
                    inode: (await stat(filePath)).ino,
                },
                {
                    isCurrentLogin: true,
                    inode: ino,
                },
            );
        } finally {
            await rm(dir, {
                recursive: true,
                force: true,
            });
        }
    });

    it('ignores plan reports and resets from a replaced login', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'auth-method-store-test-'));
        try {
            const store = openAuthMethodStore(dir);
            const originalSecret = 'fixture-original-plan';
            const {id, name} = await store.add({
                name: 'Team plan',
                kind: AuthMethodKind.ClaudePlan,
                secret: originalSecret,
            });
            const original = {
                id,
                secret: originalSecret,
            };
            const replacement = {
                id,
                secret: 'fixture-replacement-plan',
            };
            const resetsAt =
                Date.now() +
                convertDuration(
                    {
                        minutes: 1,
                    },
                    {
                        milliseconds: true,
                    },
                ).milliseconds;
            const [
                ,
                markedOriginal,
            ] = await Promise.all([
                store.update({
                    ...replacement,
                    name,
                }),
                store.setPlanLimitResetsAt({
                    authMethod: original,
                    resetsAt,
                }),
            ]);
            const afterLateReport = (await store.list()).map(({planLimitResetsAt}) => {
                return planLimitResetsAt;
            });
            const markedReplacement = await store.setPlanLimitResetsAt({
                authMethod: replacement,
                resetsAt,
            });
            const clearedOriginal = await store.setPlanLimitResetsAt({
                authMethod: original,
                resetsAt: undefined,
            });
            assert.deepEquals(
                {
                    markedOriginal,
                    afterLateReport,
                    markedReplacement,
                    clearedOriginal,
                    afterLateReset: (await store.list()).map(({planLimitResetsAt}) => {
                        return planLimitResetsAt;
                    }),
                },
                {
                    markedOriginal: false,
                    afterLateReport: [undefined],
                    markedReplacement: true,
                    clearedOriginal: false,
                    afterLateReset: [resetsAt],
                },
            );
        } finally {
            await rm(dir, {
                recursive: true,
                force: true,
            });
        }
    });

    it('saves a disabled method as disabled and an enabled one as unset', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'auth-method-store-test-'));
        try {
            const store = openAuthMethodStore(dir);
            const botKey = await store.add({
                name: 'Bot key',
                kind: AuthMethodKind.ClaudeApiKey,
                secret: 'sk-ant-bot',
                scopes: [
                    AuthScope.Bots,
                ],
            });
            await store.update({
                id: botKey.id,
                name: 'Bot key',
                secret: undefined,
                scopes: [
                    AuthScope.Bots,
                ],
                isDisabled: true,
            });
            const disabled = await store.list();
            await store.update({
                id: botKey.id,
                name: 'Bot key',
                secret: undefined,
                scopes: [
                    AuthScope.Bots,
                ],
                isDisabled: false,
            });

            assert.deepEquals(
                [
                    disabled,
                    await store.list(),
                ].map((authMethods) => {
                    return authMethods.map(({scopes, isDisabled}) => {
                        return {
                            scopes,
                            isDisabled,
                        };
                    });
                }),
                [
                    [
                        {
                            scopes: [
                                AuthScope.Bots,
                            ],
                            isDisabled: true,
                        },
                    ],
                    [
                        {
                            scopes: [
                                AuthScope.Bots,
                            ],
                            isDisabled: undefined,
                        },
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

    it('saves every tab as unset and refuses no tabs', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'auth-method-store-test-'));
        try {
            const store = openAuthMethodStore(dir);
            const botKey = await store.add({
                name: 'Bot key',
                kind: AuthMethodKind.ClaudeApiKey,
                secret: 'sk-ant-bot',
                scopes: [
                    AuthScope.Bots,
                ],
            });
            const sharedKey = await store.add({
                name: 'Shared key',
                kind: AuthMethodKind.ClaudeApiKey,
                secret: 'sk-ant-shared',
                scopes: [
                    AuthScope.Bots,
                    AuthScope.Review,
                    AuthScope.Build,
                ],
            });
            await assert.throws(
                store.update({
                    id: botKey.id,
                    name: 'Bot key',
                    secret: undefined,
                    scopes: [],
                }),
                {
                    matchMessage: 'at least one tab',
                },
            );

            assert.deepEquals(
                (await store.list()).map(({id, scopes}) => {
                    return {
                        id,
                        scopes,
                    };
                }),
                [
                    {
                        id: botKey.id,
                        scopes: [
                            AuthScope.Bots,
                        ],
                    },
                    {
                        id: sharedKey.id,
                        scopes: undefined,
                    },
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
