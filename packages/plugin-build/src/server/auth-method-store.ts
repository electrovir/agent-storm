// cspell:word securestorage
import {AuthMethodColor} from '@agent-storm/plugin-usage/src/usage-api.js';
import {check} from '@augment-vir/assert';
import {
    createCuid2,
    extractErrorMessage,
    getEnumValues,
    PromiseQueue,
    type PartialWithUndefined,
    type SelectFrom,
} from '@augment-vir/common';
import {createSingleFlight, writeFileAtomically} from 'agent-storm-util';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {defineShape, enumShape, nullableShape, parseJsonWithShape} from 'object-shape-tester';
import {
    AiProvider,
    AuthBilling,
    AuthMethodKind,
    authMethodKinds,
    AuthScope,
    usesCustomProvider,
} from '../build-api.js';
import {isPlanSpent} from '../util/auth-default-settings.js';
import {customProviderUrlEnvName} from './providers/codex-rpc.js';

/**
 * Every variable each provider takes a credential from. A thread's auth method clears these from
 * the folder's environment, so a key the folder's shell exports can't outrank it.
 */
export const providerAuthEnvNames: Readonly<Record<AiProvider, ReadonlyArray<string>>> = {
    [AiProvider.Claude]: [
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_AUTH_TOKEN',
        'CLAUDE_CODE_OAUTH_TOKEN',
        'CLAUDE_SECURESTORAGE_CONFIG_DIR',
    ],
    [AiProvider.Codex]: [
        'CODEX_API_KEY',
        'OPENAI_API_KEY',
    ],
    [AiProvider.Antigravity]: [
        'GEMINI_API_KEY',
        'GOOGLE_API_KEY',
        'GEMINI_HOME',
    ],
    [AiProvider.Custom]: [
        authMethodKinds[AuthMethodKind.CustomApiKey].envName,
        customProviderUrlEnvName,
    ],
};

const storedAuthMethodsShape = defineShape({
    authMethods: [
        {
            id: '',
            name: '',
            kind: enumShape(AuthMethodKind),
            secret: '',
            color: nullableShape(enumShape(AuthMethodColor)),
            fallbackAuthMethodId: nullableShape(''),
            scopes: nullableShape([
                enumShape(AuthScope),
            ]),
            isDisabled: nullableShape(false),
            planLimitResetsAt: nullableShape(0),
            customProviderId: nullableShape(''),
            allowsRestrictedData: nullableShape(false),
            isLoginRefused: nullableShape(false),
        },
    ],
});

export type StoredAuthMethod = (typeof storedAuthMethodsShape.runtimeType)['authMethods'][number];

/** Only a method billing a Claude plan falls back, and only to another Claude login or API key. */
function checkFallback({
    id,
    kind,
    fallbackAuthMethodId,
    authMethods,
}: Readonly<
    SelectFrom<StoredAuthMethod, {id: true; kind: true; fallbackAuthMethodId: true}> & {
        authMethods: ReadonlyArray<StoredAuthMethod>;
    }
>) {
    if (!fallbackAuthMethodId) {
        return;
    }
    const fallback = authMethods.find((authMethod) => authMethod.id === fallbackAuthMethodId);
    if (
        authMethodKinds[kind].billing !== AuthBilling.ClaudePlan ||
        !fallback ||
        authMethodKinds[fallback.kind].provider !== authMethodKinds[kind].provider ||
        fallback.id === id
    ) {
        throw new Error('Pick a different saved Claude login or API key to fall back to.');
    }
}

/** Every tab saves as unset, so a tab added later allows the method too. */
function toStoredScopes(scopes: ReadonlyArray<AuthScope> | null | undefined) {
    if (scopes && !scopes.length) {
        throw new Error('Pick at least one tab the auth method can be used in.');
    }
    return !scopes || getEnumValues(AuthScope).every((scope) => scopes.includes(scope))
        ? undefined
        : [
              ...scopes,
          ];
}

/**
 * The saved auth methods with their secrets, in a file only the user's account can read, listed by
 * name. Overlapping reads share the file read. The next read after it settles picks up hand edits.
 */
export function openAuthMethodStore(dataDir: string) {
    const filePath = join(dataDir, 'auth-methods.json');
    const pendingChanges = new PromiseQueue();
    const fileRead = createSingleFlight(() => {
        return readFile(filePath, 'utf8').catch((error: unknown) => {
            if (check.hasKey(error, 'code') && error.code === 'ENOENT') {
                return undefined;
            }
            throw error;
        });
    });

    async function readStored() {
        const contents = await fileRead.run();
        if (contents == undefined) {
            return [];
        }
        try {
            return parseJsonWithShape(contents, storedAuthMethodsShape).authMethods.toSorted(
                (first, second) => first.name.localeCompare(second.name),
            );
        } catch (error) {
            /** Saving over a file that didn't parse would lose every secret in it. */
            throw new Error(
                `Fix or delete '${filePath}', which isn't valid: ${extractErrorMessage(error)}`,
                {
                    cause: error,
                },
            );
        }
    }

    async function change(
        update: (authMethods: ReadonlyArray<StoredAuthMethod>) => StoredAuthMethod[] | boolean,
    ) {
        return await pendingChanges.add(async () => {
            const authMethods = update(await readStored());
            if (check.isBoolean(authMethods)) {
                return authMethods;
            }
            await writeFileAtomically({
                path: filePath,
                contents: JSON.stringify({
                    authMethods,
                } satisfies typeof storedAuthMethodsShape.runtimeType),
                mode: 0o600,
            });
            fileRead.discard();
            return true;
        });
    }

    /** Leaves out disabled ones, so nothing logs in to their accounts or reads their usage. */
    async function readEnabled() {
        return (await readStored()).filter(({isDisabled}) => !isDisabled);
    }

    return {
        async listIds() {
            return (await readStored()).map(({id}) => id);
        },
        /** Without secrets. */
        async list() {
            return (await readStored()).map((authMethod) => {
                return {
                    id: authMethod.id,
                    name: authMethod.name,
                    kind: authMethod.kind,
                    color: authMethod.color,
                    fallbackAuthMethodId: authMethod.fallbackAuthMethodId,
                    scopes: authMethod.scopes,
                    isDisabled: authMethod.isDisabled,
                    planLimitResetsAt: isPlanSpent(authMethod)
                        ? authMethod.planLimitResetsAt
                        : undefined,
                    customProviderId: authMethod.customProviderId,
                    allowsRestrictedData: authMethod.allowsRestrictedData,
                    isLoginRefused: authMethod.isLoginRefused,
                };
            });
        },
        /** With secrets, for starting a provider. Leaves out disabled ones. */
        listWithSecrets: readEnabled,
        /** With its secret, for starting a provider. Undefined for a disabled one. */
        async findWithSecret(id: string) {
            return (await readEnabled()).find((authMethod) => authMethod.id === id);
        },
        async add({
            name,
            kind,
            secret,
            color,
            fallbackAuthMethodId,
            scopes,
            customProviderId,
            allowsRestrictedData,
        }: Readonly<
            Omit<StoredAuthMethod, 'id' | 'isDisabled' | 'planLimitResetsAt' | 'isLoginRefused'>
        >) {
            const id = createCuid2();
            const storedScopes = toStoredScopes(scopes);
            if (!!customProviderId !== usesCustomProvider[authMethodKinds[kind].provider]) {
                throw new Error('Only a custom provider API key belongs to a custom provider.');
            }
            await change((authMethods) => {
                checkFallback({
                    id,
                    kind,
                    fallbackAuthMethodId,
                    authMethods,
                });
                return [
                    ...authMethods,
                    {
                        id,
                        name,
                        kind,
                        secret,
                        color,
                        fallbackAuthMethodId,
                        scopes: storedScopes,
                        customProviderId,
                        allowsRestrictedData: allowsRestrictedData || undefined,
                    },
                ];
            });
            return {
                id,
                name,
                kind,
                color,
                fallbackAuthMethodId,
                scopes: storedScopes,
                customProviderId,
                allowsRestrictedData: allowsRestrictedData || undefined,
            };
        },
        async update({
            id,
            name,
            secret,
            color,
            fallbackAuthMethodId,
            scopes,
            isDisabled,
            allowsRestrictedData,
        }: Readonly<
            {
                id: string;
                name: string;
                /** Unset keeps the current secret. */
                secret: string | undefined;
            } & PartialWithUndefined<{
                /** Unset for none. */
                color: AuthMethodColor;
                /** Unset for none. */
                fallbackAuthMethodId: string;
                /** Unset for every tab. */
                scopes: ReadonlyArray<AuthScope>;
                isDisabled: boolean;
                allowsRestrictedData: boolean;
            }>
        >) {
            const storedScopes = toStoredScopes(scopes);
            await change((authMethods) => {
                const updated = authMethods.find((authMethod) => authMethod.id === id);
                if (!updated) {
                    throw new Error('That auth method no longer exists.');
                }
                checkFallback({
                    id,
                    kind: updated.kind,
                    fallbackAuthMethodId,
                    authMethods,
                });
                return authMethods.map((authMethod) => {
                    return authMethod.id === id
                        ? {
                              ...authMethod,
                              name,
                              secret: secret || authMethod.secret,
                              color,
                              fallbackAuthMethodId,
                              scopes: storedScopes,
                              isDisabled: isDisabled || undefined,
                              allowsRestrictedData: allowsRestrictedData || undefined,
                              /** A new token may be on another plan. */
                              planLimitResetsAt: secret ? undefined : authMethod.planLimitResetsAt,
                              isLoginRefused: secret ? undefined : authMethod.isLoginRefused,
                          }
                        : authMethod;
                });
            });
        },
        /**
         * Does nothing once the saved login no longer matches the one the thread logged in with.
         * Returns whether that changed anything.
         */
        async setIsLoginRefused({
            authMethod: {id, secret},
            isLoginRefused,
        }: Readonly<{
            authMethod: Readonly<SelectFrom<StoredAuthMethod, {id: true; secret: true}>>;
            isLoginRefused: boolean;
        }>) {
            return await change((authMethods) => {
                const index = authMethods.findIndex((authMethod) => {
                    return authMethod.id === id && authMethod.secret === secret;
                });
                const authMethod = authMethods[index];
                return !authMethod || !!authMethod.isLoginRefused === isLoginRefused
                    ? false
                    : authMethods.with(index, {
                          ...authMethod,
                          isLoginRefused: isLoginRefused || undefined,
                      });
            });
        },
        /** Returns whether the saved login still matches the one used for the plan request. */
        async setPlanLimitResetsAt({
            authMethod: {id, secret},
            resetsAt,
        }: Readonly<{
            authMethod: Readonly<SelectFrom<StoredAuthMethod, {id: true; secret: true}>>;
            resetsAt: number | undefined;
        }>) {
            return await change((authMethods) => {
                const index = authMethods.findIndex((authMethod) => {
                    return authMethod.id === id && authMethod.secret === secret;
                });
                const authMethod = authMethods[index];
                if (!authMethod) {
                    return false;
                }
                return (authMethod.planLimitResetsAt ?? undefined) === resetsAt
                    ? true
                    : authMethods.with(index, {
                          ...authMethod,
                          planLimitResetsAt: resetsAt,
                      });
            });
        },
        /** Returns the removed method with its secret, disabled or not, for cleaning up after it. */
        async remove(id: string) {
            const removed = (await readStored()).find((authMethod) => authMethod.id === id);
            await change((authMethods) => {
                return authMethods
                    .filter((authMethod) => authMethod.id !== id)
                    .map((authMethod) => {
                        return authMethod.fallbackAuthMethodId === id
                            ? {
                                  ...authMethod,
                                  fallbackAuthMethodId: undefined,
                              }
                            : authMethod;
                    });
            });
            return removed;
        },
    };
}

export type AuthMethodStore = ReturnType<typeof openAuthMethodStore>;
