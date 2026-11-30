// cspell:word securestorage
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {join} from 'node:path';
import {createClaudePlanHomeEnv, findSignInUrl, removeClaudePlanHome} from './claude-plan-login.js';

describe(findSignInUrl.name, () => {
    it('finds the link once it is followed by more output', () => {
        const url =
            'https://claude.com/cai/oauth/authorize?code=true&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback';

        assert.deepEquals(
            [
                findSignInUrl(`Browser didn't open? Use the URL below to sign in\r\r\n${url}`),
                findSignInUrl(
                    `Browser didn't open? Use the URL below to sign in\r\r\n${url}\r\r\n`,
                ),
            ],
            [
                undefined,
                url,
            ],
        );
    });
});

describe(createClaudePlanHomeEnv.name, () => {
    it('points Claude at the plan folder and drops other logins', () => {
        assert.deepEquals(
            createClaudePlanHomeEnv({
                env: {
                    PATH: '/bin',
                    ANTHROPIC_API_KEY: 'key',
                    CLAUDE_SECURESTORAGE_CONFIG_DIR: '/elsewhere',
                    CLAUDE_CONFIG_DIR: '/elsewhere',
                    UNSET: undefined,
                },
                planHome: '/plans/one',
            }),
            {
                PATH: '/bin',
                CLAUDE_CONFIG_DIR: '/plans/one',
            },
        );
    });
});

describe(removeClaudePlanHome.name, () => {
    it('refuses a folder outside the plan folders and the plan folders themselves', async () => {
        const dataDir = '/data';
        await Promise.all(
            [
                join(dataDir, 'claude-plans', '..', 'shared'),
                join(dataDir, 'claude-plans'),
                '/elsewhere',
            ].map(async (planHome) => {
                await assert.throws(
                    removeClaudePlanHome({
                        env: {},
                        dataDir,
                        planHome,
                    }),
                );
            }),
        );
    });
});
