import {HttpStatus} from '@augment-vir/common';
import fastifyStatic from '@fastify/static';
import {type FastifyInstance} from 'fastify';
import {stat} from 'node:fs/promises';
import {join, sep} from 'node:path';
import {frontendDir, frontendIndexPath} from './file-paths.js';

/**
 * Serves the frontend build, and the app's page for every other GET, since the frontend routes by
 * URL path.
 */
export async function serveFrontend(server: FastifyInstance) {
    await server.register(fastifyStatic, {
        root: frontendDir,
        /** Serves the brotli copies the frontend build writes beside its hashed files. */
        preCompressed: true,
        cacheControl: false,
        setHeaders(reply, filePath) {
            /** A hashed file's name changes with its contents, so it never needs checking again. */
            reply.header(
                'cache-control',
                filePath.startsWith(join(frontendDir, 'assets', sep))
                    ? 'public, max-age=31536000, immutable'
                    : 'no-cache',
            );
        },
    });
    server.setNotFoundHandler(async (request, reply) => {
        if (request.method !== 'GET' || request.url.startsWith('/assets/')) {
            return await reply.code(HttpStatus.NotFound).send();
        } else if (await stat(frontendIndexPath).catch(() => undefined)) {
            return await reply.sendFile('index.html');
        } else {
            /** `npm start` is still writing its first frontend build. */
            return await reply
                .code(HttpStatus.ServiceUnavailable)
                .header('cache-control', 'no-store')
                .type('text/html')
                .send(
                    '<meta charset="utf-8" /><meta http-equiv="refresh" content="1" />Building the frontend…',
                );
        }
    });
}
