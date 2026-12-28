import {ThreadOrigin, type Settings} from '@agent-storm/common';
import {getObjectTypedKeys, type PartialWithUndefined, type SelectFrom} from '@augment-vir/common';
import {
    checkValidShape,
    defineShape,
    enumShape,
    optionalShape,
    recordShape,
} from 'object-shape-tester';
import {
    AiProvider,
    authMethodKinds,
    buildPluginId,
    type AuthMethod,
    type AuthScope,
} from '../build-api.js';
import {pluginThreadModelLabels, readModelDefaults} from './model-default-settings.js';

/** An auth method id for each provider that has a default. */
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
    /**
     * Keyed by the origin of a plugin's threads. Overrides the folder and global defaults, for that
     * origin's existing threads too.
     */
    origins: optionalShape(
        recordShape({
            keys: enumShape(ThreadOrigin),
            values: providerAuthDefaultsShape,
            partial: true,
        }),
        {
            alsoUndefined: true,
        },
    ),
});

export type AuthDefaults = typeof authDefaultsShape.runtimeType;

/** In `accountPluginSettings`, since each account picks its own, like the model defaults. */
const authDefaultsKey = `${buildPluginId}:auth-defaults`;

export function readAuthDefaults(
    settings: Readonly<SelectFrom<Settings, {accountPluginSettings: true}>> | undefined,
): AuthDefaults {
    const stored: unknown = settings?.accountPluginSettings?.[authDefaultsKey];
    return checkValidShape(stored, authDefaultsShape)
        ? stored
        : {
              global: {},
              folders: {},
          };
}

/**
 * The auth method ids a thread tries, in order: its own, its origin's, its folder's default, then
 * the global default.
 */
export function listAuthMethodCandidates({
    defaults,
    folder,
    provider,
    threadAuthMethodId,
    origin,
}: Readonly<{
    defaults: Readonly<AuthDefaults>;
    /** A worktree's repo, since a worktree uses its repo's default. */
    folder: string;
    provider: AiProvider;
    threadAuthMethodId: string | undefined;
    /** Undefined for a chat that hasn't started a thread yet. */
    origin: ThreadOrigin | undefined;
}>) {
    return [
        threadAuthMethodId,
        origin ? defaults.origins?.[origin]?.[provider] : undefined,
        defaults.folders[folder]?.[provider],
        defaults.global[provider],
    ];
}

/**
 * Every background origin has a model picked and, for that model's provider, an auth method that is
 * still saved.
 */
export function isBackgroundAuthPicked({
    settings,
    authMethodIds,
}: Readonly<{
    settings: Readonly<SelectFrom<Settings, {accountPluginSettings: true}>> | undefined;
    authMethodIds: ReadonlyArray<string>;
}>) {
    const modelDefaults = readModelDefaults(settings);
    const authDefaults = readAuthDefaults(settings);
    return getObjectTypedKeys(pluginThreadModelLabels).every((origin) => {
        const modelDefault = modelDefaults.origins?.[origin];
        const authMethodId =
            modelDefault && authDefaults.origins?.[origin]?.[modelDefault.provider];
        return !!authMethodId && authMethodIds.includes(authMethodId);
    });
}

/**
 * The saved methods a thread of `provider` in `scope` may log in with. Unset `scope` keeps every
 * tab's, as for a default any tab can follow. Leaves out disabled ones unless `includesDisabled`.
 */
export function filterUsableAuthMethods<
    const Method extends Readonly<
        SelectFrom<AuthMethod, {kind: true; scopes: true; isDisabled: true; customProviderId: true}>
    >,
>({
    authMethods,
    provider,
    customProviderId,
    scope,
    includesDisabled,
}: Readonly<
    {
        authMethods: ReadonlyArray<Method>;
        provider: AiProvider;
        /** The thread's, which only a `custom` thread has. */
        customProviderId: string | undefined;
        scope: AuthScope | undefined;
    } & PartialWithUndefined<{
        includesDisabled: boolean;
    }>
>) {
    return authMethods.filter((authMethod) => {
        return (
            (includesDisabled || !authMethod.isDisabled) &&
            authMethodKinds[authMethod.kind].provider === provider &&
            (authMethod.customProviderId || undefined) === customProviderId &&
            (!scope || !authMethod.scopes || authMethod.scopes.includes(scope))
        );
    });
}

export function findAuthCandidate<Match>({
    candidateIds,
    findById,
    startIndex = 0,
}: Readonly<{
    candidateIds: ReadonlyArray<string | undefined>;
    findById: (id: string) => Match | undefined;
    startIndex?: number | undefined;
}>) {
    /** Stops at the first match, so later candidates are never looked up. */
    for (let index = startIndex; index < candidateIds.length; index++) {
        const candidateId = candidateIds[index];
        if (!candidateId) {
            continue;
        }
        const match = findById(candidateId);
        if (match != undefined) {
            return match;
        }
    }
    return undefined;
}

type FallbackMethod = SelectFrom<
    AuthMethod,
    {
        id: true;
        kind: true;
        customProviderId: true;
        allowsRestrictedData: true;
    }
>;

/**
 * Whether `fallback` can stand in for `authMethod`: a different method of the same provider and
 * custom provider, and never a method that disallows restricted data in place of one that allows
 * it. `authMethod.id` is `undefined` for a method that isn't saved yet.
 */
export function canFallBackTo({
    authMethod,
    fallback,
}: Readonly<{
    authMethod: Readonly<Omit<FallbackMethod, 'id'> & {id: string | undefined}>;
    fallback: Readonly<FallbackMethod>;
}>) {
    return (
        authMethod.id !== fallback.id &&
        authMethodKinds[authMethod.kind].provider === authMethodKinds[fallback.kind].provider &&
        (authMethod.customProviderId || undefined) === (fallback.customProviderId || undefined) &&
        (!authMethod.allowsRestrictedData || !!fallback.allowsRestrictedData)
    );
}

type LoginMethod = FallbackMethod &
    SelectFrom<
        AuthMethod,
        {
            fallbackAuthMethodId: true;
            planLimitResetsAt: true;
        }
    >;

/** The plan login reached its plan limit, which hasn't reset yet. */
export function isPlanSpent({
    planLimitResetsAt,
}: Readonly<SelectFrom<AuthMethod, {planLimitResetsAt: true}>>) {
    return (planLimitResetsAt ?? 0) > Date.now();
}

/**
 * The first method in the fallback chain starting at `authMethod` whose plan isn't spent, which is
 * what a thread picking `authMethod` logs in with. The chain's last method when every one is, since
 * a spent plan can still bill extra usage. The return type is written out because this recurses.
 */
export function skipSpentPlans<const Method extends Readonly<LoginMethod>>({
    authMethod,
    authMethods,
    visitedIds = [],
}: Readonly<
    {
        authMethod: Method;
        authMethods: ReadonlyArray<Method> | ReadonlyMap<string, Method>;
    } & PartialWithUndefined<{
        visitedIds: ReadonlyArray<string>;
    }>
>): Method {
    const {fallbackAuthMethodId} = authMethod;
    if (!isPlanSpent(authMethod) || fallbackAuthMethodId == undefined) {
        return authMethod;
    }
    /** A Map lets the auth picker, which calls this on every render, skip scanning its list. */
    const fallback =
        'get' in authMethods
            ? authMethods.get(fallbackAuthMethodId)
            : authMethods.find(({id}) => id === fallbackAuthMethodId);
    return fallback &&
        canFallBackTo({
            authMethod,
            fallback,
        }) &&
        !visitedIds.includes(fallback.id)
        ? skipSpentPlans({
              authMethod: fallback,
              authMethods,
              visitedIds: [
                  ...visitedIds,
                  authMethod.id,
              ],
          })
        : authMethod;
}

/**
 * The saved method a thread with `candidateIds` logs in with, past any spent plans. The first saved
 * method when no candidate matches, and undefined only when the provider has none.
 */
export function findLoginAuthMethod<const Method extends Readonly<LoginMethod>>({
    candidateIds,
    authMethods,
}: Readonly<{
    candidateIds: ReadonlyArray<string | undefined>;
    /** Only the ones the thread may use, as `filterUsableAuthMethods` lists them. */
    authMethods: ReadonlyArray<Method>;
}>) {
    const authMethod =
        findAuthCandidate({
            candidateIds,
            findById(candidateId) {
                return authMethods.find(({id}) => id === candidateId);
            },
        }) || authMethods[0];
    return authMethod
        ? skipSpentPlans({
              authMethod,
              authMethods,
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
        accountPluginSettings: {
            ...settings.accountPluginSettings,
            [authDefaultsKey]: defaults,
        },
    };
}
