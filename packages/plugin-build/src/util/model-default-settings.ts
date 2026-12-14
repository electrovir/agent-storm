import {ThreadOrigin, type Settings} from '@agent-storm/common';
import {
    checkValidShape,
    defineShape,
    enumShape,
    nullableShape,
    optionalShape,
    recordShape,
} from 'object-shape-tester';
import {AiProvider, buildPluginId, ReasoningEffort, RuntimeMode} from '../build-api.js';

/** The model and effort a new AI chat starts with. */
export const modelDefaultShape = defineShape({
    provider: enumShape(AiProvider),
    /** The custom provider of a `custom` default. Unset for every other provider. */
    customProviderId: nullableShape(''),
    /** Empty for the provider's default model. */
    model: '',
    /** Unset for the model's default effort. */
    effort: nullableShape(enumShape(ReasoningEffort)),
    /** Unset for standard speed. */
    speedTier: nullableShape(''),
    /** Optional so defaults saved before it existed still pass the shape check. */
    isUltracodeEnabled: optionalShape(false, {
        alsoUndefined: true,
    }),
});

export type ModelDefault = typeof modelDefaultShape.runtimeType;

/** The background threads whose model and auth the Settings modal sets. */
export const pluginThreadModelLabels: Readonly<
    Record<ThreadOrigin.Review | ThreadOrigin.Watch, string>
> = {
    [ThreadOrigin.Review]: 'Manual review model',
    [ThreadOrigin.Watch]: 'Watch mode model',
};

const modelDefaultsShape = defineShape({
    global: nullableShape(modelDefaultShape),
    /** Keyed by repo path. A worktree uses its repo's. */
    folders: recordShape({
        keys: '',
        values: modelDefaultShape,
        partial: true,
    }),
    /**
     * Keyed by the origin of a plugin's threads. Overrides the folder and global defaults, and
     * switches that origin's existing threads too.
     */
    origins: optionalShape(
        recordShape({
            keys: enumShape(ThreadOrigin),
            values: modelDefaultShape,
            partial: true,
        }),
        {
            alsoUndefined: true,
        },
    ),
});

export type ModelDefaults = typeof modelDefaultsShape.runtimeType;

/** In `accountPluginSettings`, since each account picks its own. */
const modelDefaultsKey = `${buildPluginId}:model-defaults`;

export function readModelDefaults(
    settings: Readonly<Pick<Settings, 'accountPluginSettings'>> | undefined,
): ModelDefaults {
    const stored: unknown = settings?.accountPluginSettings?.[modelDefaultsKey];
    return checkValidShape(stored, modelDefaultsShape)
        ? stored
        : {
              global: undefined,
              folders: {},
              origins: undefined,
          };
}

/**
 * The model a new thread of `origin` in `folder` starts with: the origin's default, else the
 * folder's, else the global one, else Claude's default model.
 */
export function resolveThreadModelDefault({
    defaults,
    folder,
    origin,
}: Readonly<{
    defaults: Readonly<ModelDefaults>;
    /** A worktree's repo, since a worktree uses its repo's default. */
    folder: string;
    origin: ThreadOrigin;
}>) {
    return (
        defaults.origins?.[origin] ||
        defaults.folders[folder] ||
        defaults.global || {
            provider: AiProvider.Claude,
            model: '',
            effort: undefined,
            speedTier: undefined,
        }
    );
}

export function writeModelDefaults({
    settings,
    defaults,
}: Readonly<{
    settings: Readonly<Settings>;
    defaults: Readonly<ModelDefaults>;
}>): Settings {
    return {
        ...settings,
        accountPluginSettings: {
            ...settings.accountPluginSettings,
            [modelDefaultsKey]: defaults,
        },
    };
}

const runtimeModeDefaultsShape = defineShape({
    global: nullableShape(enumShape(RuntimeMode)),
    /** Keyed by repo path. A worktree uses its repo's. */
    folders: recordShape({
        keys: '',
        values: enumShape(RuntimeMode),
        partial: true,
    }),
});

/** The runtime mode new threads start in: the global default and each folder's own. */
export type RuntimeModeDefaults = typeof runtimeModeDefaultsShape.runtimeType;

/** Stored beside the model defaults, for the same reason. */
const runtimeModeDefaultsKey = `${buildPluginId}:runtime-mode-defaults`;

export function readRuntimeModeDefaults(
    settings: Readonly<Pick<Settings, 'pluginSettings'>> | undefined,
): RuntimeModeDefaults {
    const stored: unknown = settings?.pluginSettings?.[runtimeModeDefaultsKey];
    return checkValidShape(stored, runtimeModeDefaultsShape)
        ? stored
        : {
              global: undefined,
              folders: {},
          };
}

/**
 * The runtime mode a new thread in `folder` starts in: the folder's, else the global one, else full
 * access.
 */
export function resolveRuntimeModeDefault({
    defaults,
    folder,
}: Readonly<{
    defaults: Readonly<RuntimeModeDefaults>;
    /** A worktree's repo, since a worktree uses its repo's default. */
    folder: string;
}>): RuntimeMode {
    return defaults.folders[folder] || defaults.global || RuntimeMode.FullAccess;
}

export function writeRuntimeModeDefaults({
    settings,
    defaults,
}: Readonly<{
    settings: Readonly<Settings>;
    defaults: Readonly<RuntimeModeDefaults>;
}>): Settings {
    return {
        ...settings,
        pluginSettings: {
            ...settings.pluginSettings,
            [runtimeModeDefaultsKey]: defaults,
        },
    };
}
