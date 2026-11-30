// cspell:word pingdotgg
import {parseCodexRateLimits} from '@agent-storm/plugin-usage/src/server/codex-plan-limits.js';
import {ensureError, extractErrorMessage, log, wrapPromiseInTimeout} from '@augment-vir/common';
import {hasErrorCode} from 'agent-storm-util';
import {convertDuration} from 'date-vir';
import {randomUUID} from 'node:crypto';
import {lstat, mkdir, readdir, readlink, rm, symlink} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {
    assertValidShape,
    checkValidShape,
    defineShape,
    enumShape,
    nullableShape,
} from 'object-shape-tester';
import {PlanResetOutcome} from '../build-api.js';
import {assertInPlanHomes} from './plan-home.js';
import {initializeCodexRpc} from './providers/codex-provider.js';
import {startCodexRpc, type CodexRpc} from './providers/codex-rpc.js';
import {filterStringEnv} from './providers/provider-session.js';

/**
 * A Codex plan login's own Codex folder holds only its login. Everything else links to Codex's own
 * folder, so its threads, config, and skills are the same ones every other login sees. This is the
 * layout of T3 Code's shadow Codex homes (`pingdotgg/t3code`
 * `apps/server/src/provider/Drivers/CodexHomeLayout.ts`).
 */
const codexPlansDirName = 'codex-plans';

/** Codex's own folder, which every plan login's folder links back to. */
export function findSharedCodexHome() {
    return process.env.CODEX_HOME || join(homedir(), '.codex');
}

/** Codex creates these lazily, so they're made in the shared folder before a plan's Codex could. */
const sharedDirNames = [
    'sessions',
    'archived_sessions',
    'sqlite',
    'shell_snapshots',
    'worktrees',
    'skills',
    'plugins',
    'cache',
    'logs',
    'mcp-oauth-locks',
    'thread-writer-locks',
];

/**
 * Kept apart per folder, as T3 Code keeps them, plus Codex's background app-server, which runs with
 * whichever login started it.
 */
const localEntryNames = [
    'log',
    'memories',
    'tmp',
    '.DS_Store',
    'app-server-control',
    'app-server-daemon',
];

/**
 * Locks Codex may make in a plan's folder before they're linked, which guard shared state and so
 * get replaced with links.
 */
const replaceableEntryNames = [
    'mcp-oauth-locks',
    'thread-writer-locks',
    '.sqlite-maintenance.lock',
];

/** The login, and the model list Codex caches per login. */
function isPrivateEntryName(name: string) {
    return (
        [
            'auth.json',
            'auth.json.lock',
            'auth.lock',
        ].includes(name) || /^models_cache(\.[^.]+)?\.json$/.test(name)
    );
}

function ignoreMissing(error: unknown): undefined {
    if (hasErrorCode(error, 'ENOENT')) {
        return undefined;
    }
    throw error;
}

/** Codex deletes a thread's lock when it lets go, so one that is left may guard a live writer. */
async function hasThreadWriterLocks(dirPath: string) {
    return (await readdir(dirPath)).some((name) => {
        return name.endsWith('.lock') && name !== '.coordination.lock';
    });
}

async function linkEntry({
    sharedHome,
    planHome,
    name,
}: Readonly<{sharedHome: string; planHome: string; name: string}>) {
    const target = resolve(sharedHome, name);
    const linkPath = join(planHome, name);
    const stats = await lstat(linkPath).catch(ignoreMissing);
    if (stats?.isSymbolicLink()) {
        if (resolve(planHome, await readlink(linkPath)) === target) {
            return;
        }
        await rm(linkPath, {
            force: true,
        });
    } else if (stats) {
        /**
         * Anything else Codex wrote into the plan's folder stays its own, which costs only that
         * entry's sharing instead of the whole login.
         */
        if (
            !replaceableEntryNames.includes(name) ||
            (name === 'thread-writer-locks' && (await hasThreadWriterLocks(linkPath)))
        ) {
            return;
        }
        await rm(linkPath, {
            recursive: true,
            force: true,
        });
    }
    await symlink(target, linkPath).catch((error: unknown) => {
        /** Another session for the same plan linked it first. */
        if (!hasErrorCode(error, 'EEXIST')) {
            throw error;
        }
    });
}

/**
 * Makes `planHome` a Codex folder of its own login that shares everything else with `sharedHome`.
 * Run before each start, which links whatever Codex added to `sharedHome` since.
 */
export async function linkCodexPlanHome({
    sharedHome,
    planHome,
}: Readonly<{sharedHome: string; planHome: string}>) {
    if (resolve(sharedHome) === resolve(planHome)) {
        throw new Error(`A Codex plan login can't use Codex's own folder, '${sharedHome}'.`);
    }
    await Promise.all(
        [
            sharedHome,
            planHome,
            ...sharedDirNames.map((name) => join(sharedHome, name)),
        ].map(async (dirPath) => {
            await mkdir(dirPath, {
                recursive: true,
            });
        }),
    );
    const [
        sharedNames,
        planNames,
    ] = await Promise.all([
        readdir(sharedHome),
        readdir(planHome),
    ]);
    /** A linked login would be the shared one. */
    await Promise.all(
        planNames.filter(isPrivateEntryName).map(async (name) => {
            if ((await lstat(join(planHome, name)).catch(ignoreMissing))?.isSymbolicLink()) {
                await rm(join(planHome, name), {
                    force: true,
                });
            }
        }),
    );
    await Promise.all(
        sharedNames
            .filter((name) => !isPrivateEntryName(name) && !localEntryNames.includes(name))
            .map(async (name) => {
                await linkEntry({
                    sharedHome,
                    planHome,
                    name,
                });
            }),
    );
}

/**
 * Deletes a plan login's folder, leaving what its links point to. Refuses any folder outside
 * `dataDir`'s plan folders, as a hand-edited secret could name.
 */
export async function removeCodexPlanHome({
    dataDir,
    planHome,
}: Readonly<{dataDir: string; planHome: string}>) {
    assertInPlanHomes({
        plansDir: join(dataDir, codexPlansDirName),
        planHome,
        providerLabel: 'Codex',
    });
    await rm(planHome, {
        recursive: true,
        force: true,
    });
}

type CodexPlanHomeParams = Readonly<{
    env: Readonly<Record<string, string | undefined>>;
    planHome: string;
}>;

/** Starts a Codex signed in with a plan login's folder just long enough for `run`. */
async function runInCodexPlanHome<const Result>({
    env,
    planHome,
    run,
}: CodexPlanHomeParams & Readonly<{run: (rpc: Readonly<CodexRpc>) => Promise<Result>}>) {
    await linkCodexPlanHome({
        sharedHome: findSharedCodexHome(),
        planHome,
    });
    const rpc = await startCodexRpc({
        cwd: planHome,
        env: {
            ...filterStringEnv(env),
            CODEX_HOME: planHome,
        },
        onNotification() {
            /** Each answer comes back in its request's response. */
        },
        onRequest(method) {
            return Promise.reject(
                new Error(`Agent Storm doesn't support Codex's ${method} request.`),
            );
        },
        onExit() {
            /** An exit rejects the request in progress, which reports it. */
        },
    });

    async function initializeAndRun() {
        await initializeCodexRpc(rpc);
        return await run(rpc);
    }

    try {
        return await wrapPromiseInTimeout(
            {
                minutes: 1,
            },
            initializeAndRun(),
        );
    } finally {
        rpc.stop();
    }
}

/** Reads a plan login's plan limits and reset credits from a Codex signed in with its folder. */
export async function readCodexPlanHomeLimits(params: CodexPlanHomeParams) {
    return await runInCodexPlanHome({
        ...params,
        async run(rpc) {
            return parseCodexRateLimits(await rpc.request('account/rateLimits/read', null));
        },
    });
}

const loginStartResponseShape = defineShape({
    authUrl: '',
    loginId: '',
});

const loginCompletedShape = defineShape({
    loginId: nullableShape(''),
    success: false,
    error: nullableShape(''),
});

const extraKeys = {
    allowExtraKeys: true,
};

const resetCreditRedeemedShape = defineShape({
    outcome: enumShape(PlanResetOutcome),
});

/** Uses the plan login's free reset of its plan limits with id `creditId`. */
export async function redeemCodexPlanHomeResetCredit({
    env,
    planHome,
    creditId,
}: CodexPlanHomeParams & Readonly<{creditId: string}>) {
    return await runInCodexPlanHome({
        env,
        planHome,
        async run(rpc) {
            const response = await rpc.request('account/rateLimitResetCredit/consume', {
                idempotencyKey: randomUUID(),
                creditId,
            });
            assertValidShape(response, resetCreditRedeemedShape, extraKeys);
            return response.outcome;
        },
    });
}

/**
 * Signs a new Codex folder in to a ChatGPT plan through Codex's own browser sign-in. Its sign-in
 * page ends on a localhost address that finishes sign-in, which a browser on another device can't
 * reach, so `sendCode` takes that address and loads it from here. `secret` resolves to the new
 * folder's path once signed in. `stop` deletes the folder, so a saved sign-in is dropped without
 * it.
 */
export function runCodexPlanSignIn({
    env,
    dataDir,
}: Readonly<{
    env: Readonly<Record<string, string | undefined>>;
    dataDir: string;
}>) {
    const planHome = join(dataDir, codexPlansDirName, randomUUID());
    const signInUrl = Promise.withResolvers<string>();
    const secret = Promise.withResolvers<string>();
    /** Mutated in place. */
    const state: {
        rpc: CodexRpc | undefined;
        loginId: string;
        isStopped: boolean;
    } = {
        rpc: undefined,
        loginId: '',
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

    function stopCodex() {
        clearTimeout(timer);
        state.isStopped = true;
        state.rpc?.stop();
    }

    async function removePlanHome() {
        await removeCodexPlanHome({
            dataDir,
            planHome,
        }).catch((error: unknown) => {
            log.warning(
                `Deleting the folder of an unsaved Codex sign-in failed: ${extractErrorMessage(error)}`,
            );
        });
    }

    function stop() {
        const error = new Error('Sign-in was canceled.');
        signInUrl.reject(error);
        secret.reject(error);
        stopCodex();
        void removePlanHome();
    }

    /** Stopping Codex after sign-in finished also ends up here, which mustn't undo the sign-in. */
    function fail(error: Error) {
        if (state.isStopped) {
            return;
        }
        signInUrl.reject(error);
        secret.reject(error);
        stopCodex();
        void removePlanHome();
    }

    async function start() {
        await linkCodexPlanHome({
            sharedHome: findSharedCodexHome(),
            planHome,
        });
        const rpc = await startCodexRpc({
            cwd: planHome,
            env: {
                ...filterStringEnv(env),
                CODEX_HOME: planHome,
            },
            onNotification(method, params) {
                if (
                    method !== 'account/login/completed' ||
                    !checkValidShape(params, loginCompletedShape, extraKeys) ||
                    params.loginId !== state.loginId
                ) {
                    return;
                }
                if (params.success) {
                    secret.resolve(planHome);
                    stopCodex();
                } else {
                    fail(new Error(params.error || 'Codex sign-in failed. Start it again.'));
                }
            },
            onRequest(method) {
                return Promise.reject(
                    new Error(`Agent Storm doesn't support Codex's ${method} request.`),
                );
            },
            onExit(reason) {
                fail(new Error(reason));
            },
        });
        state.rpc = rpc;
        /** A stop while Codex started couldn't stop it, and may have run before the folder was made. */
        if (state.isStopped) {
            rpc.stop();
            await removePlanHome();
            return;
        }
        await initializeCodexRpc(rpc);
        const response = await rpc.request('account/login/start', {
            type: 'chatgpt',
        });
        assertValidShape(response, loginStartResponseShape, extraKeys);
        state.loginId = response.loginId;
        signInUrl.resolve(response.authUrl);
    }

    start().catch((error: unknown) => {
        fail(ensureError(error));
    });

    return {
        signInUrl: signInUrl.promise,
        secret: secret.promise,
        /** Loads the localhost address the sign-in page ended on, as the user pasted it. */
        async sendCode(code: string) {
            const redirectUrl = URL.parse(
                URL.parse(await signInUrl.promise)?.searchParams.get('redirect_uri') || '',
            );
            const callbackUrl = URL.parse(code.trim());
            if (!redirectUrl) {
                throw new Error("Codex's sign-in page has no address to finish on.");
            } else if (
                !callbackUrl ||
                callbackUrl.origin !== redirectUrl.origin ||
                callbackUrl.pathname !== redirectUrl.pathname
            ) {
                throw new Error(
                    `Paste the whole address of the page sign-in ended on, starting with ${redirectUrl.origin}${redirectUrl.pathname}.`,
                );
            }
            /**
             * Codex says how it went in `account/login/completed`, except for a rejected address,
             * such as one from an older sign-in, which it answers with a 400 and keeps waiting.
             */
            const response = await fetch(callbackUrl);
            if (!response.ok) {
                throw new Error(
                    `Codex rejected that address: ${(await response.text()) || response.statusText}`,
                );
            }
        },
        stop,
    };
}
