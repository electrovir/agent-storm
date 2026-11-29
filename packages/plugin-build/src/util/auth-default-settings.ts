import {type Settings} from '@agent-storm/common';
import {type PartialWithUndefined} from '@augment-vir/common';
import {checkValidShape, defineShape, enumShape, recordShape} from 'object-shape-tester';
import {AiProvider, buildPluginId, type AuthMethod} from '../build-api.js';

/** An auth method id, or `providerLoginAuthMethodId`, for each provider that has a default. */
const providerAuthDefaultsShape = recordShape({
    keys: enumShape(AiProvider),
    values: '',
    partial: true,
});

export type ProviderAuthDefaults = typeof providerAuthDefaultsShape.runtimeType;

const authDefaultsShape = defineShape({
    global: providerAuthDefaultsShape,
    /** Keyed by repo path. A worktree uses its repo's. */
    folders: recordShape({
        keys: '',
        values: providerAuthDefaultsShape,
        partial: true,
    }),
});

export type AuthDefaults = typeof authDefaultsShape.runtimeType;

/** Outside the plugin's own `pluginSettings` entry for the same reason as the model defaults. */
const authDefaultsKey = `${buildPluginId}:auth-defaults`;

export function readAuthDefaults(
    settings: Readonly<Pick<Settings, 'pluginSettings'>> | undefined,
): AuthDefaults {
    const stored: unknown = settings?.pluginSettings?.[authDefaultsKey];
    return checkValidShape(stored, authDefaultsShape)
        ? stored
        : {
              global: {},
              folders: {},
          };
}

/**
 * The auth method ids a thread tries, in order: its own, its folder's default, then the global
 * default.
 */
export function listAuthMethodCandidates({
    defaults,
    folder,
    provider,
    threadAuthMethodId,
}: Readonly<{
    defaults: Readonly<AuthDefaults>;
    /** A worktree's repo, since a worktree uses its repo's default. */
    folder: string;
    provider: AiProvider;
    threadAuthMethodId: string | undefined;
}>) {
    return [
        threadAuthMethodId,
        defaults.folders[folder]?.[provider],
        defaults.global[provider],
    ];
}

/**
 * The first of `candidateIds` that names a saved method of the thread's provider, skipping ones
 * deleted or saved for the other provider. Undefined for the provider's own login.
 */
export function pickAuthMethodId({
    candidateIds,
    availableIds,
}: Readonly<{
    candidateIds: ReadonlyArray<string | undefined>;
    /** The ids of the provider's saved methods, plus `providerLoginAuthMethodId`. */
    availableIds: ReadonlyArray<string>;
}>) {
    return candidateIds.find((id) => !!id && availableIds.includes(id));
}

/** The plan token reached its plan limit, which hasn't reset yet. */
export function isPlanSpent({planLimitResetsAt}: Readonly<Pick<AuthMethod, 'planLimitResetsAt'>>) {
    return (planLimitResetsAt ?? 0) > Date.now();
}

/**
 * The first method in the fallback chain starting at `authMethod` whose plan isn't spent, which is
 * what a thread picking `authMethod` logs in with. Undefined when every one is. The return type is
 * written out because this recurses.
 */
export function skipSpentPlans<
    const Method extends Readonly<
        Pick<AuthMethod, 'id' | 'fallbackAuthMethodId' | 'planLimitResetsAt'>
    >,
>({
    authMethod,
    authMethods,
    visitedIds = [],
}: Readonly<
    {
        authMethod: Method;
        authMethods: ReadonlyArray<Method>;
    } & PartialWithUndefined<{
        visitedIds: ReadonlyArray<string>;
    }>
>): Method | undefined {
    if (!isPlanSpent(authMethod)) {
        return authMethod;
    }
    const fallback = authMethods.find(({id}) => id === authMethod.fallbackAuthMethodId);
    return fallback && fallback.id !== authMethod.id && !visitedIds.includes(fallback.id)
        ? skipSpentPlans({
              authMethod: fallback,
              authMethods,
              visitedIds: [
                  ...visitedIds,
                  authMethod.id,
              ],
          })
        : undefined;
}

export function writeAuthDefaults({
    settings,
    defaults,
}: Readonly<{
    settings: Readonly<Settings>;
    defaults: Readonly<AuthDefaults>;
}>) {
    return {
        ...settings,
        pluginSettings: {
            ...settings.pluginSettings,
            [authDefaultsKey]: defaults,
        },
    };
}
