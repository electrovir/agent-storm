import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {parsePluginLaunch, serializePluginLaunch} from './plugin-launch.js';

describe(parsePluginLaunch.name, () => {
    it('reads back a serialized launch', () => {
        const launch = {
            pluginId: 'bots',
            ownerId: 'bot-1',
            isUnattended: true,
            env: {
                BOT_RUN: '1',
            },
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
                        env: {
                            PORT: '1',
                        },
                    },
                },
            },
        };
        assert.deepEquals(parsePluginLaunch(serializePluginLaunch(launch)), launch);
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
