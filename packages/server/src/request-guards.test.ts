import {assert} from '@augment-vir/assert';
import {HttpStatus} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import fastify from 'fastify';
import {guardRequests, isSameOrigin, securityHeaders} from './request-guards.js';

describe(isSameOrigin.name, () => {
    const host = 'localhost:41880';

    it('allows a request without an origin', () => {
        assert.isTrue(
            isSameOrigin({
                origin: undefined,
                host,
                isHttps: true,
            }),
        );
    });
    it('allows the origin the request was sent to', () => {
        assert.isTrue(
            isSameOrigin({
                origin: 'https://LOCALHOST:41880',
                host,
                isHttps: true,
            }),
        );
    });
    it('rejects another port of the same host', () => {
        assert.isFalse(
            isSameOrigin({
                origin: 'https://localhost:41881',
                host,
                isHttps: true,
            }),
        );
    });
    it('rejects the wrong scheme', () => {
        assert.isFalse(
            isSameOrigin({
                origin: 'http://localhost:41880',
                host,
                isHttps: true,
            }),
        );
    });
});

describe(guardRequests.name, () => {
    async function createGuardedServer() {
        const server = fastify();
        guardRequests({
            server,
            isHttps: false,
        });
        server.get('/', async () => {
            return await Promise.resolve('ok');
        });
        await server.ready();
        return server;
    }

    it('adds the security headers to found and not-found responses', async () => {
        const server = await createGuardedServer();
        const responses = await Promise.all(
            [
                '/',
                '/missing',
            ].map(async (url) => {
                return await server.inject({
                    url,
                    headers: {
                        host: 'localhost:41880',
                    },
                });
            }),
        );
        assert.deepEquals(
            responses.map((response) => {
                return {
                    statusCode: response.statusCode,
                    csp: response.headers['content-security-policy'],
                    contentTypeOptions: response.headers['x-content-type-options'],
                };
            }),
            [
                {
                    statusCode: HttpStatus.Ok,
                    csp: securityHeaders['content-security-policy'],
                    contentTypeOptions: securityHeaders['x-content-type-options'],
                },
                {
                    statusCode: HttpStatus.NotFound,
                    csp: securityHeaders['content-security-policy'],
                    contentTypeOptions: securityHeaders['x-content-type-options'],
                },
            ],
        );
    });
    it('rejects a request from another origin', async () => {
        const server = await createGuardedServer();
        const response = await server.inject({
            url: '/',
            headers: {
                host: 'localhost:41880',
                origin: 'http://localhost:5173',
            },
        });
        assert.deepEquals(
            {
                statusCode: response.statusCode,
                csp: response.headers['content-security-policy'],
            },
            {
                statusCode: HttpStatus.Forbidden,
                csp: securityHeaders['content-security-policy'],
            },
        );
    });
});
