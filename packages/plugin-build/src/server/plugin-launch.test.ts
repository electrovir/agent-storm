import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {parsePluginLaunch, serializePluginLaunch} from './plugin-launch.js';

const launch = {
    pluginId: 'bots',
    ownerId: 'bot-1',
    isUnattended: true,
    tools: {
        allowedTools: [
            'Read',
        ],
        disallowedTools: [],
        additionalDirectories: [],
        mcpServers: {
            browser: {
                command: 'node',
                args: [
                    'server.js',
                ],
            },
        },
    },
};

describe(parsePluginLaunch.name, () => {
    it('reads back a serialized launch', () => {
        assert.deepEquals(parsePluginLaunch(serializePluginLaunch(launch)), launch);
    });
    it('drops the variables an older version saved with a launch', () => {
        assert.deepEquals(
            parsePluginLaunch(
                JSON.stringify({
                    ...launch,
                    env: [
                        {
                            name: 'GITHUB_TOKEN',
                            value: 'secret',
                        },
                    ],
                    tools: {
                        ...launch.tools,
                        mcpServers: {
                            browser: {
                                ...launch.tools.mcpServers.browser,
                                env: {
                                    PORT: '1',
                                },
                            },
                        },
                    },
                }),
            ),
            launch,
        );
    });
    it('reads a launch saved without isUnattended as attended', () => {
        assert.isFalse(
            parsePluginLaunch(
                JSON.stringify({
                    pluginId: 'bots',
                    ownerId: 'bot-1',
                    env: [],
                }),
            ).isUnattended,
        );
    });
    it('rejects a launch missing its owner', () => {
        assert.throws(() => {
            parsePluginLaunch(
                JSON.stringify({
                    pluginId: 'bots',
                    env: [],
                }),
            );
        });
    });
});

describe(serializePluginLaunch.name, () => {
    it('saves none of the variables a launch object carries', () => {
        /** A variable, not a literal, so the extra key gets past TypeScript like a parsed row's. */
        const launchWithEnv = {
            ...launch,
            env: {
                GITHUB_TOKEN: 'secret',
            },
        };
        assert.isFalse(serializePluginLaunch(launchWithEnv).includes('secret'));
    });
});
