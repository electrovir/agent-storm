/**
 * Starts the release server that `build-release.script.ts` built into `dist-release/` and waits for
 * it to log that it's listening, then stops it and the PTY daemon it started. A bundling mistake
 * builds fine and only crashes when the bundle loads, which makes every install of that release
 * roll back, while `npm start` runs the sources and never notices.
 *
 * Runs as its own instance, with a throwaway data folder and a spare port, so it never touches the
 * running app's daemon, files, or port. The server runs as if a launcher started it, which skips
 * the HTTPS setup a fresh data folder would otherwise stop at.
 */
import {log} from '@augment-vir/common';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync} from 'node:fs';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';

/** Generous, since a CI runner can be slow to load the bundle and start the daemon. */
const startTimeoutMs = 120_000;
const stopTimeoutMs = 10_000;
const listeningPattern = /Agent Storm server listening on /;

/** A port nothing listens on right now. */
async function findSparePort() {
    const server = createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    server.close();
    await once(server, 'close');
    if (!address || typeof address === 'string') {
        throw new Error('Failed to find a spare port.');
    }
    return address.port;
}

const serverScriptPath = resolve(
    import.meta.dirname,
    '..',
    '..',
    '..',
    'dist-release',
    'server',
    'index.js',
);
if (!existsSync(serverScriptPath)) {
    throw new Error(`${serverScriptPath} is missing. Run \`npm run build:release\` first.`);
}

/**
 * Short names, because the daemon's socket lands inside this folder and macOS caps a socket path at
 * 104 bytes, where `tmpdir()` alone is already about 50.
 */
const dataDir = await mkdtemp(resolve(tmpdir(), 'as-rc-'));
const [
    serverPort,
    launcherPort,
] = await Promise.all([
    findSparePort(),
    findSparePort(),
]);

/**
 * Set here rather than only on the server, so the daemon client imported below reaches this
 * instance's daemon. They're read when `agent-storm-util` first loads, which is why nothing above
 * imports it.
 */
Object.assign(process.env, {
    AGENT_STORM_INSTANCE: `rc-${process.pid}`,
    AGENT_STORM_DATA_DIR: dataDir,
    BACKEND_PORT: String(serverPort),
    AGENT_STORM_LAUNCHER_ORIGIN: `https://localhost:${launcherPort}`,
});

const server = spawn(
    process.execPath,
    [
        serverScriptPath,
    ],
    {
        env: process.env,
        stdio: [
            'ignore',
            'pipe',
            'pipe',
        ],
        windowsHide: true,
    },
);
const serverExit = once(server, 'exit');
const output: string[] = [];

/**
 * Resolves once the server logs that it's listening, and rejects if it exits or takes too long
 * first.
 */
const started = new Promise<void>((resolvePromise, rejectPromise) => {
    const timeout = setTimeout(() => {
        rejectPromise(new Error(`The release server didn't start within ${startTimeoutMs}ms.`));
    }, startTimeoutMs);
    function onOutput(chunk: Buffer) {
        output.push(chunk.toString());
        if (listeningPattern.test(output.join(''))) {
            clearTimeout(timeout);
            resolvePromise();
        }
    }
    server.stdout.on('data', onOutput);
    server.stderr.on('data', onOutput);
    void serverExit.then(
        ([
            code,
            signal,
        ]) => {
            clearTimeout(timeout);
            rejectPromise(
                new Error(`The release server exited before it started (${signal ?? code}).`),
            );
        },
    );
});

async function stopServer() {
    if (server.exitCode != undefined || server.signalCode != undefined) {
        return;
    }
    server.kill('SIGTERM');
    const forceKill = setTimeout(() => {
        server.kill('SIGKILL');
    }, stopTimeoutMs);
    await serverExit;
    clearTimeout(forceKill);
}

/** The daemon is detached so panes outlive the server, so stopping the server leaves it running. */
async function stopDaemon() {
    const [
        {shutdownDaemon},
        {waitForDaemonGone},
    ] = await Promise.all([
        import('@agent-storm/server/src/daemon/daemon-client.js'),
        import('@agent-storm/server/src/daemon/ensure-daemon.js'),
    ]);
    await shutdownDaemon().catch(() => {
        /* No daemon started, or it's already gone; the wait below decides. */
    });
    if (
        !(await waitForDaemonGone({
            seconds: 5,
        }))
    ) {
        throw new Error('The release PTY daemon is still running after its shutdown.');
    }
}

try {
    await started;
    log.success(`The release server started: ${serverScriptPath}`);
} catch (error) {
    log.error(output.join(''));
    throw error;
} finally {
    await stopServer();
    await stopDaemon();
    await rm(dataDir, {
        recursive: true,
        force: true,
        /** Windows can hold a file a moment after the process that opened it exits. */
        maxRetries: 5,
    });
}
