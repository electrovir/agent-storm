// cspell:word agy
import {readAntigravityPlanLimits} from '@agent-storm/plugin-usage/src/server/antigravity-plan-limits.js';
import {ensureError, extractErrorMessage, log, omitObjectKeys} from '@augment-vir/common';
import {convertDuration} from 'date-vir';
import {spawn, type ChildProcess} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtemp, rm, symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {assertInPlanHomes} from './plan-home.js';
import {
    AntigravityLoginKind,
    antigravityPlanHomesDirName,
    createAntigravityEnv,
    prepareAntigravityHome,
    type AntigravityLogin,
} from './providers/antigravity-home.js';

/**
 * The Google sign-in link `agy acp --login` prints. Followed by whitespace so a link cut off at the
 * end of an output chunk isn't taken whole.
 */
export function findAntigravitySignInUrl(output: string) {
    return output.match(/(https:\/\/accounts\.google\.com\/\S+)\s/)?.[1];
}

/**
 * Deletes a plan login's home, leaving the shared conversations its links point to. Refuses any
 * folder outside `dataDir`'s plan logins, as a hand-edited secret could name.
 */
export async function removeAntigravityPlanHome({
    dataDir,
    planHome,
}: Readonly<{dataDir: string; planHome: string}>) {
    assertInPlanHomes({
        plansDir: join(dataDir, antigravityPlanHomesDirName),
        planHome,
        providerLabel: 'Antigravity',
    });
    await rm(planHome, {
        recursive: true,
        force: true,
    });
}

/** Reads a plan login's plan limits from an Antigravity CLI signed in with its folder. */
export async function readAntigravityPlanHomeLimits({
    cwd,
    env,
    planHome,
}: Readonly<{
    cwd: string;
    env: Readonly<Record<string, string | undefined>>;
    planHome: string;
}>) {
    const login: AntigravityLogin = {
        kind: AntigravityLoginKind.Plan,
        home: planHome,
        apiKey: undefined,
    };
    await prepareAntigravityHome(login);
    /** `agy usage` ignores `GEMINI_HOME` and reads `$HOME/.gemini`. */
    const usageHome = await mkdtemp(join(tmpdir(), 'agent-storm-agy-usage-'));
    try {
        await symlink(planHome, join(usageHome, '.gemini'));
        return await readAntigravityPlanLimits({
            cwd,
            env: {
                ...createAntigravityEnv({
                    env,
                    login,
                }),
                HOME: usageHome,
            },
        });
    } finally {
        await rm(usageHome, {
            recursive: true,
            force: true,
        });
    }
}

/**
 * Signs a new Gemini home in to Google through `agy acp --login`, which prints a link and waits for
 * the code the last sign-in page shows, or that page's address, which `sendCode` passes on.
 * `secret` resolves to the new home's path once signed in. `stop` deletes the home, so a saved
 * sign-in is dropped without it.
 */
export function runAntigravityPlanSignIn({
    env,
    dataDir,
}: Readonly<{
    env: Readonly<Record<string, string | undefined>>;
    dataDir: string;
}>) {
    const login: AntigravityLogin = {
        kind: AntigravityLoginKind.Plan,
        home: join(dataDir, antigravityPlanHomesDirName, randomUUID()),
        apiKey: undefined,
    };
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

    function stopAntigravity() {
        clearTimeout(timer);
        state.isStopped = true;
        state.child?.kill();
    }

    async function removeLogin() {
        await removeAntigravityPlanHome({
            dataDir,
            planHome: login.home,
        }).catch((error: unknown) => {
            log.warning(
                `Deleting an unsaved Antigravity plan sign-in failed: ${extractErrorMessage(error)}`,
            );
        });
    }

    function stop() {
        const error = new Error('Sign-in was canceled.');
        signInUrl.reject(error);
        secret.reject(error);
        stopAntigravity();
        void removeLogin();
    }

    /** `agy` exiting after sign-in finished also ends up here, which mustn't undo the sign-in. */
    function fail(error: Error) {
        if (state.isStopped) {
            return;
        }
        signInUrl.reject(error);
        secret.reject(error);
        stopAntigravity();
        void removeLogin();
    }

    async function start() {
        await prepareAntigravityHome(login);
        /** A stop while the home was made may have run before it existed. */
        if (state.isStopped) {
            await removeLogin();
            return;
        }
        const child = spawn(
            // eslint-disable-next-line sonarjs/no-os-command-from-path
            'agy',
            [
                'acp',
                '--disable-telemetry',
                '--gemini-dir',
                login.home,
                '--login',
            ],
            {
                cwd: login.home,
                /** Without a display, `agy` only prints the link instead of opening a browser. */
                env: createAntigravityEnv({
                    env: omitObjectKeys(env, [
                        'DISPLAY',
                        'WAYLAND_DISPLAY',
                    ]),
                    login,
                }),
            },
        );
        state.child = child;
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
            state.output += chunk;
            const url = findAntigravitySignInUrl(state.output);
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
                secret.resolve(login.home);
                stopAntigravity();
            } else {
                fail(
                    new Error(
                        state.errorOutput.trim().split('\n').at(-1) ||
                            'Antigravity sign-in failed. Start it again.',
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
        /** Passes on the code the last sign-in page shows, or that page's address. */
        sendCode(code: string) {
            /** `agy` reads one line, so anything after a line break would be lost. */
            if (!code.trim() || /\s/.test(code.trim())) {
                throw new Error("Paste only the code the last page shows, or that page's address.");
            }
            state.child?.stdin?.write(`${code.trim()}\n`);
        },
        stop,
    };
}
