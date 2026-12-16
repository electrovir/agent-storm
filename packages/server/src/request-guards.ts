// cspell:word nosniff

import {HttpStatus} from '@augment-vir/common';
import {type FastifyInstance} from 'fastify';
import {sandboxedFilesPath} from './sandboxed-files.js';

/** Sent with every response. */
export const securityHeaders = {
    /**
     * Stops any page from framing the app. `SameSite=Strict` cookies don't: a page on another port
     * of the same host is the same site, so it could frame the app logged in.
     */
    'content-security-policy': "frame-ancestors 'none'",
    'x-content-type-options': 'nosniff',
} as const;

/**
 * Whether a request's `Origin` header, when it has one, is the origin the request was sent to. A
 * page on another port of the same host is the same site, so `SameSite=Strict` cookies alone would
 * still let it call the API logged in.
 */
export function isSameOrigin({
    origin,
    host,
    isHttps,
}: Readonly<{
    origin: string | undefined;
    /** The request's host and port, as the browser sent it. */
    host: string;
    /** Whether the browser reached the server over https, which a proxy in front of it may end. */
    isHttps: boolean;
}>) {
    return (
        origin == undefined ||
        origin.toLowerCase() === `http${isHttps ? 's' : ''}://${host}`.toLowerCase()
    );
}

/**
 * Adds {@link securityHeaders} to every response, and answers 403 to every request that
 * {@link isSameOrigin} rejects, WebSocket upgrades included. Sandboxed files skip the origin check:
 * the sandboxed pages that load them send `Origin: null`.
 */
export function guardRequests({
    server,
    isHttps,
}: Readonly<{
    server: FastifyInstance;
    isHttps: boolean;
}>) {
    server.addHook('onRequest', async (request, reply) => {
        reply.headers(securityHeaders);
        if (
            !request.url.startsWith(sandboxedFilesPath) &&
            !isSameOrigin({
                origin: request.headers.origin,
                host: request.host,
                isHttps,
            })
        ) {
            return await reply.code(HttpStatus.Forbidden).send();
        }
        return undefined;
    });
}
