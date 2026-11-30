// cspell:words securestorage claudeai
import {ensureError, extractErrorMessage, log, omitObjectKeys} from '@augment-vir/common';
import {runCommand} from 'agent-storm-util';
import {convertDuration} from 'date-vir';
import {spawn, type ChildProcess} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {AiProvider} from '../build-api.js';
import {providerAuthEnvNames} from './auth-method-store.js';
import {assertInPlanHomes} from './plan-home.js';
import {filterStringEnv} from './providers/provider-session.js';

/**
 * Each saved Claude plan login is a Claude config folder in here. Claude Code keeps a config
 * folder's login in a keychain entry named for the folder, so these logins and the user's own never
 * sign each other out.
 */
const planHomesDirName = 'claude-plans';

/**
 * The sign-in page link `claude auth login` prints. Followed by whitespace so a link cut off at the
 * end of an output chunk isn't taken whole.
 */
export function findSignInUrl(output: string) {
    return output.match(/(https:\/\/\S+\/oauth\/authorize\S+)\s/)?.[1];
}

/**
 * An environment where Claude runs entirely in the plan login's folder `planHome`, for signing it
 * in and out and reading its usage. Threads only take the folder's login, through
 * `CLAUDE_SECURESTORAGE_CONFIG_DIR`.
 */
export function createClaudePlanHomeEnv({
    env,
    planHome,
}: Readonly<{
    env: Readonly<Record<string, string | undefined>>;
    planHome: string;
}>) {
    return {
        ...omitObjectKeys(filterStringEnv(env), providerAuthEnvNames[AiProvider.Claude]),
        CLAUDE_CONFIG_DIR: planHome,
    };
}

/**
 * Signs the plan login in `planHome` out, which deletes its keychain entry, then deletes its
 * folder. Refuses any folder outside `dataDir`'s plan logins, as a hand-edited file could name.
 */
export async function removeClaudePlanHome({
    env,
    dataDir,
    planHome,
}: Readonly<{
    env: Readonly<Record<string, string | undefined>>;
    dataDir: string;
    planHome: string;
}>) {
    assertInPlanHomes({
        plansDir: join(dataDir, planHomesDirName),
        planHome,
        providerLabel: 'Claude',
    });
    /** A login that never finished has nothing to sign out. */
    await runCommand(
        'claude',
        [
            'auth',
            'logout',
        ],
        {
            env: createClaudePlanHomeEnv({
                env,
                planHome,
            }),
            timeout: {
                seconds: 30,
            },
        },
    ).catch(() => undefined);
    await rm(planHome, {
        recursive: true,
        force: true,
    });
}

/**
 * Signs a new Claude config folder in to a Claude plan through `claude auth login`. The sign-in
 * page sends the browser on this computer back to Claude on its own; anywhere else, it shows a code
 * that `sendCode` passes on. `secret` resolves to the new folder's path once signed in. `stop`
 * signs the folder out and deletes it, so a saved sign-in is dropped without it.
 */
export function runClaudePlanLogin({
    env,
    dataDir,
}: Readonly<{
    env: Readonly<Record<string, string | undefined>>;
    dataDir: string;
}>) {
    const planHome = join(dataDir, planHomesDirName, randomUUID());
    const signInUrl = Promise.withResolvers<string>();
    const secret = Promise.withResolvers<string>();
    /** Mutated in place. */
    const state: {
        child: ChildProcess | undefined;
        output: string;
        errorOutput: string;
        isStopped: boolean;
    } = {
        child: undefined,
        output: '',
        errorOutput: '',
        isStopped: false,
    };

    const timer = setTimeout(
        () => {
            fail(new Error('Sign-in timed out. Start it again.'));
        },
        convertDuration(
            {
                minutes: 15,
            },
            {
                milliseconds: true,
            },
        ).milliseconds,
    );

    function stopClaude() {
        clearTimeout(timer);
        state.isStopped = true;
        state.child?.kill();
    }

    async function removeLogin() {
        await removeClaudePlanHome({
            env,
            dataDir,
            planHome,
        }).catch((error: unknown) => {
            log.warning(
                `Deleting an unsaved Claude plan sign-in failed: ${extractErrorMessage(error)}`,
            );
        });
    }

    function stop() {
        const error = new Error('Sign-in was canceled.');
        signInUrl.reject(error);
        secret.reject(error);
        stopClaude();
        void removeLogin();
    }

    /** Claude exiting after sign-in finished also ends up here, which mustn't undo the sign-in. */
    function fail(error: Error) {
        if (state.isStopped) {
            return;
        }
        signInUrl.reject(error);
        secret.reject(error);
        stopClaude();
        void removeLogin();
    }

    async function start() {
        await mkdir(planHome, {
            recursive: true,
        });
        /** A stop while the folder was made may have run before it existed. */
        if (state.isStopped) {
            await removeLogin();
            return;
        }
        const child = spawn(
            // eslint-disable-next-line sonarjs/no-os-command-from-path
            'claude',
            [
                'auth',
                'login',
                '--claudeai',
            ],
            {
                cwd: planHome,
                env: createClaudePlanHomeEnv({
                    env,
                    planHome,
                }),
            },
        );
        state.child = child;
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
            state.output += chunk;
            const url = findSignInUrl(state.output);
            if (url) {
                signInUrl.resolve(url);
            }
        });
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
            state.errorOutput += chunk;
        });
        child.on('error', (error) => {
            fail(error);
        });
        child.on('exit', (exitCode) => {
            if (exitCode === 0) {
                secret.resolve(planHome);
                stopClaude();
            } else {
                fail(
                    new Error(
                        state.errorOutput.trim().split('\n').at(-1) ||
                            'Claude sign-in failed. Start it again.',
                    ),
                );
            }
        });
    }

    start().catch((error: unknown) => {
        fail(ensureError(error));
    });

    return {
        signInUrl: signInUrl.promise,
        secret: secret.promise,
        /** Passes on the code the sign-in page shows. */
        sendCode(code: string) {
            /**
             * Claude only complains on stderr about a code missing the `#` in its middle, then
             * keeps waiting, so the user would never hear about it.
             */
            if (!code.trim().includes('#')) {
                throw new Error(
                    "That doesn't look like the full code. Copy all of it, including the # in the middle.",
                );
            }
            state.child?.stdin?.write(`${code.trim()}\n`);
        },
        stop,
    };
}
