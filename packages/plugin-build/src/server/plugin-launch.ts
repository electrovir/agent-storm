import {pluginThreadToolsShape} from '@agent-storm/common';
import {getObjectTypedEntries, typedObjectFromEntries} from '@augment-vir/common';
import {
    assertWrapValidShape,
    checkValidShape,
    defineShape,
    optionalShape,
} from 'object-shape-tester';

const pluginLaunchShape = defineShape({
    /** The plugin that started the thread, which gives more variables for its provider. */
    pluginId: '',
    /** What in that plugin the thread belongs to, such as a bot's id. */
    ownerId: '',
    /** Declines every request the thread makes, since nobody is there to answer it. */
    isUnattended: false,
    env: [
        {
            name: '',
            value: '',
        },
    ],
    /** Unset for a thread whose tools only its runtime mode and folder set. */
    tools: optionalShape(pluginThreadToolsShape, {
        alsoUndefined: true,
    }),
});

/** How a plugin started a thread, as a thread's `pluginLaunch` column holds it. */
export type PluginLaunch = Readonly<
    Omit<typeof pluginLaunchShape.runtimeType, 'env'> & {
        /** Set on the thread's provider over the folder's own variables. */
        env: Readonly<Record<string, string>>;
    }
>;

export function serializePluginLaunch(launch: PluginLaunch) {
    return JSON.stringify({
        ...launch,
        env: getObjectTypedEntries(launch.env).map(
            ([
                name,
                value,
            ]) => {
                return {
                    name,
                    value,
                };
            },
        ),
    } satisfies typeof pluginLaunchShape.runtimeType);
}

const objectShape = defineShape({});

/** Throws on a value that isn't a launch, so a thread never starts without its owner's variables. */
export function parsePluginLaunch(json: string) {
    const parsed: unknown = JSON.parse(json);
    const launch = assertWrapValidShape(
        /** A launch saved without `isUnattended` is attended. */
        checkValidShape(parsed, objectShape)
            ? {
                  isUnattended: false,
                  ...parsed,
              }
            : parsed,
        pluginLaunchShape,
    );
    return {
        ...launch,
        env: typedObjectFromEntries(
            launch.env.map(({name, value}) => {
                return [
                    name,
                    value,
                ] as const;
            }),
        ),
    };
}
