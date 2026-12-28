import {assertWrap, waitUntil} from '@augment-vir/assert';
import {extractErrorMessage, log} from '@augment-vir/common';
import {agentStormUpdateConfig, getReleaseDir, PortEnvVar, ReleaseDir} from 'agent-storm';
import {launcherOriginPath, versionsDir, writeFileAtomically} from 'agent-storm-util';
import {convertDuration} from 'date-vir';
import {type ChildProcess, spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer as createHttpServer} from 'node:http';
import {createServer as createHttpsServer} from 'node:https';
import {type AddressInfo, createServer as createNetServer} from 'node:net';
import {resolve} from 'node:path';
import {type Duplex} from 'node:stream';
import {checkValidShape} from 'object-shape-tester';
import {
    activateVersion,
    readLocalVersionStatus,
    rejectVersion,
    type ReleaseVersion,
} from 'update-vir';
import {
    launcherOriginEnvVar,
    launcherRestartRequestShape,
    launcherSwitchRequestShape,
    markReleaseRunning,
} from '../release-build.js';
import {readPublicAddress} from './public-address.js';
import {proxyRequest, proxyUpgrade} from './reverse-proxy.js';

/**
 * Runs the active installed release behind a proxy that owns the browser's port, so the release
 * underneath can be swapped without the browser's URL changing. A release that fails to start is
 * rejected and the version before it runs instead.
 */

type RunningServer = {
    version: ReleaseVersion;
    port: number;
    process: ChildProcess;
};

const launcherState: {
    server: RunningServer | undefined;
    isSwitching: boolean;
    publicServer: Awaited<ReturnType<typeof startPublicServer>> | undefined;
} = {
    server: undefined,
    isSwitching: false,
    publicServer: undefined,
};

async function findFreePort() {
    const probe = createNetServer();
    probe.listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const {port} = probe.address() satisfies string | AddressInfo | null as AddressInfo;
    probe.close();
    await once(probe, 'close');
    return port;
}

async function isServingApp(port: number) {
    try {
        const response = await fetch(`http://127.0.0.1:${port}/`, {
            signal: AbortSignal.timeout(
                convertDuration(
                    {
                        seconds: 5,
                    },
                    {
                        milliseconds: true,
                    },
                ).milliseconds,
            ),
        });
        return response.ok;
    } catch {
        return false;
    }
}

async function stopServer(server: Readonly<RunningServer>) {
    if (server.process.exitCode != undefined || server.process.signalCode != undefined) {
        return;
    }
    const exited = once(server.process, 'exit');
    server.process.kill('SIGTERM');
    const killTimer = setTimeout(
        () => {
            server.process.kill('SIGKILL');
        },
        convertDuration(
            {
                seconds: 10,
            },
            {
                milliseconds: true,
            },
        ).milliseconds,
    );
    await exited;
    clearTimeout(killTimer);
}

/** Starts `version`'s server and resolves once it serves the app, which is its smoke test. */
async function startServer(version: ReleaseVersion): Promise<RunningServer> {
    const port = await findFreePort();
    const serverProcess = spawn(
        process.execPath,
        [
            resolve(getReleaseDir(version), ReleaseDir.Server, 'index.js'),
        ],
        {
            /** The IPC channel is how the server asks to switch to a version it installed. */
            stdio: [
                'inherit',
                'inherit',
                'inherit',
                'ipc',
            ],
            env: {
                ...process.env,
                [PortEnvVar.Backend]: String(port),
                [launcherOriginEnvVar]: assertWrap.isDefined(launcherState.publicServer).origin,
            },
        },
    );
    const server: RunningServer = {
        version,
        port,
        process: serverProcess,
    };
    serverProcess.on('message', async (message) => {
        if (checkValidShape(message, launcherSwitchRequestShape)) {
            try {
                await switchTo(message.switchTo);
            } catch (error) {
                log.error(
                    `Agent Storm failed to switch to ${message.switchTo}: ${extractErrorMessage(error)}`,
                );
                process.exit(1);
            }
        } else if (checkValidShape(message, launcherRestartRequestShape)) {
            try {
                await restart();
            } catch (error) {
                log.error(`Agent Storm failed to restart: ${extractErrorMessage(error)}`);
                process.exit(1);
            }
        }
    });
    /** Only the running server exiting on its own ends the launcher; a stopped one was replaced. */
    serverProcess.on('exit', (code) => {
        if (launcherState.server === server) {
            process.exit(code ?? 1);
        }
    });
    try {
        await Promise.race([
            waitUntil.isTrue(
                () => isServingApp(port),
                {
                    interval: {
                        milliseconds: 200,
                    },
                    timeout: {
                        minutes: 1,
                    },
                },
                `Agent Storm ${version} never started serving the app.`,
            ),
            once(serverProcess, 'exit').then(() => {
                throw new Error(`Agent Storm ${version} exited while starting.`);
            }),
        ]);
    } catch (error) {
        await stopServer(server);
        throw error;
    }
    return server;
}

/**
 * Replaces the running server with `version`'s. When the new version fails to start, it's rejected
 * and the replaced version starts again.
 */
async function switchTo(version: ReleaseVersion) {
    const replacedServer = launcherState.server;
    if (launcherState.isSwitching || !replacedServer || replacedServer.version === version) {
        return;
    }
    launcherState.isSwitching = true;
    launcherState.server = undefined;
    try {
        await stopServer(replacedServer);
        try {
            launcherState.server = await startServer(version);
            await activateVersion({
                config: agentStormUpdateConfig,
                version,
            });
            log.success(`Agent Storm switched to ${version}.`);
        } catch (error) {
            log.error(
                `Agent Storm ${version} failed to start, so ${replacedServer.version} is running again: ${extractErrorMessage(error)}`,
            );
            const failedServer = launcherState.server;
            launcherState.server = undefined;
            if (failedServer) {
                await stopServer(failedServer);
            }
            await rejectVersion({
                config: agentStormUpdateConfig,
                version,
            });
            launcherState.server = await startServer(replacedServer.version);
        }
    } finally {
        launcherState.isSwitching = false;
    }
}

/** Undefined while no server is ready to take requests. */
function getTargetPort() {
    return launcherState.isSwitching ? undefined : launcherState.server?.port;
}

/**
 * Listens on the browser's port: on every network over https, or, without a usable certificate,
 * only on loopback over http, where the server serves only its HTTPS setup.
 */
async function startPublicServer() {
    const publicAddress = await readPublicAddress();
    const server = publicAddress.tlsOptions
        ? createHttpsServer(publicAddress.tlsOptions)
        : createHttpServer();
    server.on('request', (incoming, response) => {
        proxyRequest({
            incoming,
            response,
            targetPort: getTargetPort(),
        });
    });
    server.on('upgrade', (incoming, socket: Duplex, head: Buffer) => {
        proxyUpgrade({
            incoming,
            socket,
            head,
            targetPort: getTargetPort(),
        });
    });
    server.listen(publicAddress.port, publicAddress.tlsOptions ? '0.0.0.0' : '127.0.0.1');
    await once(server, 'listening');
    await writeFileAtomically({
        path: launcherOriginPath,
        contents: publicAddress.origin,
    });
    if (publicAddress.problem) {
        log.warning(
            `Agent Storm only serves its HTTPS setup, at ${publicAddress.origin} on this computer: ${publicAddress.problem}`,
        );
    }
    return {
        server,
        origin: publicAddress.origin,
    };
}

/**
 * Starts the running version again behind a new public server, which picks up a certificate the
 * HTTPS setup just made.
 */
async function restart() {
    const replacedServer = launcherState.server;
    const replacedPublicServer = launcherState.publicServer;
    if (launcherState.isSwitching || !replacedServer || !replacedPublicServer) {
        return;
    }
    launcherState.isSwitching = true;
    launcherState.server = undefined;
    try {
        await stopServer(replacedServer);
        const closed = once(replacedPublicServer.server, 'close');
        replacedPublicServer.server.close();
        replacedPublicServer.server.closeAllConnections();
        await closed;
        launcherState.publicServer = await startPublicServer();
        launcherState.server = await startServer(replacedServer.version);
        log.success(`Agent Storm restarted at ${launcherState.publicServer.origin}`);
    } finally {
        launcherState.isSwitching = false;
    }
}

await markReleaseRunning();
launcherState.publicServer = await startPublicServer();

(
    [
        'SIGINT',
        'SIGTERM',
    ] satisfies ReadonlyArray<NodeJS.Signals>
).forEach((signal) => {
    process.on(signal, async () => {
        const server = launcherState.server;
        launcherState.server = undefined;
        if (server) {
            await stopServer(server);
        }
        process.exit(0);
    });
});

const activeVersions = await readLocalVersionStatus({
    config: agentStormUpdateConfig,
});
if (!activeVersions) {
    throw new Error(`No Agent Storm release is active in ${versionsDir}.`);
}
try {
    launcherState.server = await startServer(activeVersions.active);
} catch (error) {
    if (!activeVersions.previous) {
        throw error;
    }
    log.error(
        `Agent Storm ${activeVersions.active} failed to start, so ${activeVersions.previous} is running instead: ${extractErrorMessage(error)}`,
    );
    await rejectVersion({
        config: agentStormUpdateConfig,
        version: activeVersions.active,
    });
    launcherState.server = await startServer(activeVersions.previous);
}

log.success(
    `Agent Storm ${launcherState.server.version} is running at ${launcherState.publicServer.origin}`,
);
