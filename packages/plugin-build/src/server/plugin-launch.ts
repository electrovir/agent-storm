import {pluginThreadToolsShape, type OwnedPluginThreadParams} from '@agent-storm/common';
import {mapObjectValues} from '@augment-vir/common';
import {
    assertWrapValidShape,
    checkValidShape,
    defineShape,
    optionalShape,
} from 'object-shape-tester';

const pluginLaunchShape = defineShape({
    /** The plugin that started the thread, whose `registerThreadOwner` reader gives its variables. */
    pluginId: '',
    /** What in that plugin the thread belongs to, such as a bot's id. */
    ownerId: '',
    /** Declines every request the thread makes, since nobody is there to answer it. */
    isUnattended: false,
    /** Unset for a thread whose tools only its runtime mode and folder set. */
    tools: optionalShape(pluginThreadToolsShape, {
        alsoUndefined: true,
    }),
});

/** How a plugin started a thread, as a thread's `pluginLaunch` column holds it. */
export type PluginLaunch = Readonly<typeof pluginLaunchShape.runtimeType>;

/**
 * Copies only the launch's own fields. A launch saved by an older version also holds the plugin's
 * variables, under `env` and each MCP server's `env`, and a shape check keeps extra keys.
 */
function pickPluginLaunch({pluginId, ownerId, isUnattended, tools}: PluginLaunch): PluginLaunch {
    return {
        pluginId,
        ownerId,
        isUnattended,
        tools: tools && {
            allowedTools: tools.allowedTools,
            disallowedTools: tools.disallowedTools,
            additionalDirectories: tools.additionalDirectories,
            mcpServers: mapObjectValues(tools.mcpServers, (name, {command, args}) => {
                return {
                    command,
                    args,
                };
            }),
        },
    };
}

export function serializePluginLaunch(launch: PluginLaunch) {
    return JSON.stringify(pickPluginLaunch(launch));
}

const objectShape = defineShape({});

/** Throws on a value that isn't a launch, so a thread never starts without its owner's variables. */
export function parsePluginLaunch(json: string) {
    const parsed: unknown = JSON.parse(json);
    return pickPluginLaunch(
        assertWrapValidShape(
            /** A launch saved without `isUnattended` is attended. */
            checkValidShape(parsed, objectShape)
                ? {
                      isUnattended: false,
                      ...parsed,
                  }
                : parsed,
            pluginLaunchShape,
        ),
    );
}

/** Throws unless the plugin's `ownerId` started the thread with this `pluginLaunch`. */
export function assertPluginLaunchOwner({
    threadId,
    pluginLaunch,
    pluginId,
    ownerId,
}: OwnedPluginThreadParams &
    Readonly<{
        pluginLaunch: PluginLaunch | undefined;
    }>) {
    if (pluginLaunch?.pluginId !== pluginId || pluginLaunch.ownerId !== ownerId) {
        throw new Error(`Thread ${threadId} wasn't started by '${ownerId}'.`);
    }
}
