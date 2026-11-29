import {check} from '@augment-vir/assert';
import {createCuid2, extractErrorMessage, type PartialWithUndefined} from '@augment-vir/common';
import {writeFileAtomically} from 'agent-storm-util';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {defineShape, enumShape, nullableShape, parseJsonWithShape} from 'object-shape-tester';
import {AiProvider, AuthMethodColor, AuthMethodKind} from '../build-api.js';
import {isPlanSpent} from '../util/auth-default-settings.js';

/**
 * Every variable each provider takes a credential from. A thread's auth method clears these from
 * the folder's environment, so a key the folder's shell exports can't outrank it.
 */
export const providerAuthEnvNames: Readonly<Record<AiProvider, ReadonlyArray<string>>> = {
    [AiProvider.Claude]: [
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_AUTH_TOKEN',
        'CLAUDE_CODE_OAUTH_TOKEN',
    ],
    [AiProvider.Codex]: [
        'CODEX_API_KEY',
        'OPENAI_API_KEY',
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
            planLimitResetsAt: nullableShape(0),
        },
    ],
});

export type StoredAuthMethod = (typeof storedAuthMethodsShape.runtimeType)['authMethods'][number];

/** Only a Claude plan token falls back, and only to another saved Claude plan token. */
function checkFallback({
    id,
    kind,
    fallbackAuthMethodId,
    authMethods,
}: Readonly<
    Pick<StoredAuthMethod, 'id' | 'kind' | 'fallbackAuthMethodId'> & {
        authMethods: ReadonlyArray<StoredAuthMethod>;
    }
>) {
    if (!fallbackAuthMethodId) {
        return;
    }
    const fallback = authMethods.find((authMethod) => authMethod.id === fallbackAuthMethodId);
    if (
        kind !== AuthMethodKind.ClaudeOauthToken ||
        fallback?.kind !== AuthMethodKind.ClaudeOauthToken ||
        fallback.id === id
    ) {
        throw new Error('Pick a different saved Claude plan token to fall back to.');
    }
}

/**
 * The saved auth methods with their secrets, in a file only the user's account can read. The file
 * is read on every call, so a hand edit applies without a restart.
 */
export function openAuthMethodStore(dataDir: string) {
    const filePath = join(dataDir, 'auth-methods.json');
    /** Mutated in place: chains each change after the previous one so none is lost. */
    const pending = {
        change: Promise.resolve(),
    };

    async function readStored() {
        const contents = await readFile(filePath, 'utf8').catch((error: unknown) => {
            if (check.hasKey(error, 'code') && error.code === 'ENOENT') {
                return undefined;
            }
            throw error;
        });
        if (contents == undefined) {
            return [];
        }
        try {
            return parseJsonWithShape(contents, storedAuthMethodsShape).authMethods;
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
        update: (authMethods: ReadonlyArray<StoredAuthMethod>) => StoredAuthMethod[],
    ) {
        const result = pending.change.then(async () => {
            await writeFileAtomically({
                path: filePath,
                contents: JSON.stringify({
                    authMethods: update(await readStored()),
                } satisfies typeof storedAuthMethodsShape.runtimeType),
                mode: 0o600,
            });
        });
        pending.change = result.catch(() => undefined);
        await result;
    }

    return {
        /** Without secrets. */
        async list() {
            return (await readStored()).map((authMethod) => {
                return {
                    id: authMethod.id,
                    name: authMethod.name,
                    kind: authMethod.kind,
                    color: authMethod.color,
                    fallbackAuthMethodId: authMethod.fallbackAuthMethodId,
                    planLimitResetsAt: isPlanSpent(authMethod)
                        ? authMethod.planLimitResetsAt
                        : undefined,
                };
            });
        },
        /** With secrets, for starting a provider. */
        listWithSecrets: readStored,
        async add({
            name,
            kind,
            secret,
            color,
            fallbackAuthMethodId,
        }: Readonly<Omit<StoredAuthMethod, 'id' | 'planLimitResetsAt'>>) {
            const id = createCuid2();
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
                    },
                ];
            });
            return {
                id,
                name,
                kind,
                color,
                fallbackAuthMethodId,
            };
        },
        async update({
            id,
            name,
            secret,
            color,
            fallbackAuthMethodId,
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
            }>
        >) {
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
                              /** A new token may be on another plan. */
                              planLimitResetsAt: secret ? undefined : authMethod.planLimitResetsAt,
                          }
                        : authMethod;
                });
            });
        },
        /**
         * Marks the plan token's plan limit reached, so threads log in with its fallback until
         * `resetsAt`, in epoch milliseconds.
         */
        async markPlanSpent({id, resetsAt}: Readonly<{id: string; resetsAt: number}>) {
            await change((authMethods) => {
                return authMethods.map((authMethod) => {
                    return authMethod.id === id
                        ? {
                              ...authMethod,
                              planLimitResetsAt: resetsAt,
                          }
                        : authMethod;
                });
            });
        },
        async remove(id: string) {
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
        },
    };
}

export type AuthMethodStore = ReturnType<typeof openAuthMethodStore>;
