import {
    httpsSetupApi,
    httpsSetupCertVirEndpoint,
    httpsSetupEndpoint,
    httpsSetupFinishEndpoint,
    httpsSetupLeafEndpoint,
    httpsSetupRootEndpoint,
} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {DeferredPromise, HttpStatus, log} from '@augment-vir/common';
import {HttpMethod} from '@rest-vir/api';
import {attachApi, createApiImplementor, implementApi, silentServerLogger} from '@rest-vir/host';
import fastify from 'fastify';
import {
    createLeafCertificate,
    createRootCertificate,
    installCertVir,
    readHttpsSetupStatus,
    runHttpsSetupStep,
    useLeafCertificate,
} from './https-setup.js';
import {type launcherRestartRequestShape} from './release-build.js';
import {guardRequests} from './request-guards.js';
import {serveFrontend} from './serve-frontend.js';
import {readTlsOptions} from './tls-options.js';

/**
 * The names a browser on this computer reaches loopback by. Any other `Host` is a page that pointed
 * its own name at this computer (DNS rebinding) to get past the browser's same-origin check.
 */
const loopbackHostnames = [
    'localhost',
    '127.0.0.1',
    '[::1]',
];

/**
 * The HTTPS setup server, not yet listening. `finished` resolves once the setup has switched the
 * `tlsCertPath` setting to a usable certificate and the response saying so is sent.
 */
export async function createHttpsSetupServer({
    origin,
}: Readonly<{
    /** Where the browser reaches this server. */
    origin: string;
}>) {
    const finished = new DeferredPromise();
    const setupState = {
        isFinished: false,
    };
    const implementor = createApiImplementor()(httpsSetupApi);
    const implementation = implementApi()(httpsSetupApi, {
        serverLogger: {
            info: silentServerLogger.info,
        },
        createHostContext() {
            return {
                context: undefined,
            };
        },
        endpoints: [
            implementor.implementEndpoint(httpsSetupEndpoint, {
                async [HttpMethod.Get]() {
                    return {
                        [HttpStatus.Ok]: {
                            responseData: await readHttpsSetupStatus(),
                        },
                    };
                },
            }),
            implementor.implementEndpoint(httpsSetupCertVirEndpoint, {
                async [HttpMethod.Post]() {
                    return {
                        [HttpStatus.Ok]: {
                            responseData: await runHttpsSetupStep(installCertVir),
                        },
                    };
                },
            }),
            implementor.implementEndpoint(httpsSetupRootEndpoint, {
                async [HttpMethod.Post]({requestData}) {
                    return {
                        [HttpStatus.Ok]: {
                            responseData: await runHttpsSetupStep(() => {
                                return createRootCertificate(requestData.password);
                            }),
                        },
                    };
                },
            }),
            implementor.implementEndpoint(httpsSetupLeafEndpoint, {
                async [HttpMethod.Post]({requestData}) {
                    return {
                        [HttpStatus.Ok]: {
                            responseData: await runHttpsSetupStep(() => {
                                return createLeafCertificate(requestData);
                            }),
                        },
                    };
                },
            }),
            implementor.implementEndpoint(httpsSetupFinishEndpoint, {
                async [HttpMethod.Post]() {
                    const status = await runHttpsSetupStep(useLeafCertificate);
                    setupState.isFinished = !status.errorMessage;
                    return {
                        [HttpStatus.Ok]: {
                            responseData: status,
                        },
                    };
                },
            }),
        ],
    });
    const server = fastify({
        /** Closing the server mustn't wait on the setup page's idle keep-alive connections. */
        forceCloseConnections: true,
    });
    guardRequests({
        server,
        isHttps: false,
    });
    server.addHook('onRequest', async (request, reply) => {
        if (!loopbackHostnames.includes(request.hostname.toLowerCase())) {
            return await reply.code(HttpStatus.Forbidden).send();
        }
        return undefined;
    });
    server.addHook('onResponse', async () => {
        if (setupState.isFinished) {
            finished.resolve();
        }
        return await Promise.resolve();
    });
    await attachApi(server, implementation, {
        externalOrigin: origin,
    });
    await serveFrontend(server);
    return {
        server,
        finished,
    };
}

/**
 * Serves only the HTTPS setup, over http on loopback, and resolves with the still listening server
 * once it's finished.
 */
async function serveHttpsSetup({
    port,
    origin,
}: Readonly<{
    port: number;
    origin: string;
}>) {
    const {server, finished} = await createHttpsSetupServer({
        origin,
    });
    await server.listen({
        port,
        host: '127.0.0.1',
    });
    await finished.promise;
    return server;
}

/**
 * TLS material for the server to serve the app with: undefined behind the launcher, which ends TLS
 * itself. Without a usable certificate, serves only the HTTPS setup first. Behind the launcher,
 * which serves the setup over http, it then has the launcher restart everything on https and never
 * resolves.
 */
export async function readTlsOptionsOrServeSetup({
    port,
    launcherOrigin,
}: Readonly<{
    port: number;
    launcherOrigin: string | undefined;
}>) {
    if (launcherOrigin?.startsWith('https:')) {
        return undefined;
    }
    if (!launcherOrigin) {
        const {tlsOptions, problem} = await readTlsOptions();
        if (tlsOptions) {
            return tlsOptions;
        }
        log.warning(
            `Agent Storm only serves its HTTPS setup until it has a usable certificate. Open http://localhost:${port} on this computer to set it up. ${problem}`,
        );
    }
    const setupServer = await serveHttpsSetup({
        port,
        origin: launcherOrigin || `http://localhost:${port}`,
    });
    if (launcherOrigin) {
        process.send?.({
            restart: true,
        } satisfies typeof launcherRestartRequestShape.runtimeType);
        /**
         * The launcher stops this process. Until then the open setup server keeps it running: with
         * nothing open, Node would exit it, and the launcher quits when its server exits first.
         */
        return await new DeferredPromise<never>().promise;
    }
    await setupServer.close();
    const restarted = await readTlsOptions();
    assert.isDefined(restarted.tlsOptions, restarted.problem);
    return restarted.tlsOptions;
}
