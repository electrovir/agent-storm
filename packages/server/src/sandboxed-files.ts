import {HttpStatus} from '@augment-vir/common';
import {hasErrorCode, isPathInside} from 'agent-storm-util';
import {type FastifyInstance} from 'fastify';
import {createHmac, randomBytes} from 'node:crypto';
import {realpath, stat} from 'node:fs/promises';
import {basename, dirname, join, relative, sep} from 'node:path';

/** The URL path every sandboxed folder is served beneath. */
export const sandboxedFilesPath = '/sandboxed-files/';

/** Signs each folder's token, so a folder keeps its URLs until the server restarts. */
const tokenSecret = randomBytes(32);

/** Each served folder's real path, by its token. */
const sandboxedFolders = new Map<string, string>();

/**
 * Serves the file at `path`, and every file in its real folder or beneath it, under one unguessable
 * token. Returns the file's URL path.
 */
export async function serveSandboxedPage(path: string) {
    const realFilePath = await realpath(path);
    const folder = dirname(realFilePath);
    const token = createHmac('sha256', tokenSecret).update(folder).digest('base64url');
    sandboxedFolders.set(token, folder);
    return `${sandboxedFilesPath}${token}/${encodeURIComponent(basename(realFilePath))}`;
}

/**
 * The path, relative to `folder` and separated with `/`, of the file `path` leads to, after
 * symlinks. Undefined when that isn't a file in `folder` or beneath it. `folder` must already be a
 * real path.
 */
export async function resolveSandboxedFile({
    folder,
    path,
}: Readonly<{
    folder: string;
    path: string;
}>) {
    try {
        const realFilePath = await realpath(join(folder, path));
        return isPathInside({
            folder,
            path: realFilePath,
        }) && (await stat(realFilePath)).isFile()
            ? /** `sendFile` forbids a relative path with Windows' `\` separators. */
              relative(folder, realFilePath).split(sep).join('/')
            : undefined;
    } catch (error) {
        if (hasErrorCode(error, 'ENOENT') || hasErrorCode(error, 'ENOTDIR')) {
            return undefined;
        }
        throw error;
    }
}

/**
 * Serves the folders {@link serveSandboxedPage} shares. Needs no login: the token is the access.
 * Needs `@fastify/static` registered first, for `sendFile`.
 */
export function serveSandboxedFiles(server: FastifyInstance) {
    server.get<{
        Params: {
            token: string;
            '*': string;
        };
    }>(`${sandboxedFilesPath}:token/*`, async (request, reply) => {
        const folder = sandboxedFolders.get(request.params.token);
        const filePath =
            folder &&
            (await resolveSandboxedFile({
                folder,
                path: request.params['*'],
            }));
        if (!folder || !filePath) {
            return await reply.code(HttpStatus.NotFound).send();
        }
        return reply
            .headers({
                /**
                 * Replaces the app's `frame-ancestors 'none'`. The sandbox keeps a page opaque even
                 * opened on its own, so it never reads the app's storage.
                 */
                'content-security-policy': 'sandbox allow-scripts',
                /** A sandboxed page's module scripts, fonts, and `fetch` calls are CORS requests. */
                'access-control-allow-origin': '*',
            })
            .sendFile(filePath, folder, {
                dotfiles: 'deny',
            });
    });
}
