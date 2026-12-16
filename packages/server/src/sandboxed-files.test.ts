import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import fastifyStatic from '@fastify/static';
import fastify from 'fastify';
import {mkdir, mkdtemp, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {guardRequests} from './request-guards.js';
import {sandboxedFilesPath, serveSandboxedFiles, serveSandboxedPage} from './sandboxed-files.js';

describe(serveSandboxedPage.name, () => {
    it('serves files beside and beneath the page, except dotfiles, and nothing that leads above it', async () => {
        const root = await mkdtemp(join(tmpdir(), 'sandboxed-files-'));
        try {
            await mkdir(join(root, '.page', 'items'), {
                recursive: true,
            });
            await writeFile(join(root, '.page', 'index.html'), '<img src="items/a.png">');
            await writeFile(join(root, '.page', 'items', 'a b.png'), 'image');
            await writeFile(join(root, '.page', '.env'), 'secret');
            await writeFile(join(root, 'secret.txt'), 'secret');
            await symlink(join(root, 'secret.txt'), join(root, '.page', 'escape.txt'));
            await symlink(join(root, '.page', 'items'), join(root, '.page', 'linked-items'));

            const server = fastify();
            await server.register(fastifyStatic, {
                root,
                serve: false,
            });
            guardRequests({
                server,
                isHttps: false,
            });
            serveSandboxedFiles(server);

            const pageUrl = await serveSandboxedPage(join(root, '.page', 'index.html'));
            const folderUrl = pageUrl.replace(/index\.html$/, '');
            const responses = await Promise.all(
                [
                    pageUrl,
                    `${folderUrl}items/a%20b.png`,
                    `${folderUrl}linked-items/a%20b.png`,
                    `${folderUrl}${encodeURIComponent('../secret.txt')}`,
                    `${folderUrl}escape.txt`,
                    `${folderUrl}items`,
                    `${folderUrl}.env`,
                    `${sandboxedFilesPath}unknown/index.html`,
                ].map(async (url) => {
                    const response = await server.inject({
                        url,
                        headers: {
                            origin: 'null',
                        },
                    });
                    return {
                        statusCode: response.statusCode,
                        body: response.body,
                    };
                }),
            );
            const pageResponse = await server.inject({
                url: pageUrl,
            });

            assert.deepEquals(
                {
                    responses,
                    contentSecurityPolicy: pageResponse.headers['content-security-policy'],
                },
                {
                    responses: [
                        {
                            statusCode: 200,
                            body: '<img src="items/a.png">',
                        },
                        {
                            statusCode: 200,
                            body: 'image',
                        },
                        {
                            statusCode: 200,
                            body: 'image',
                        },
                        {
                            statusCode: 404,
                            body: '',
                        },
                        {
                            statusCode: 404,
                            body: '',
                        },
                        {
                            statusCode: 404,
                            body: '',
                        },
                        {
                            statusCode: 403,
                            body: '{"statusCode":403,"error":"Forbidden","message":"Forbidden"}',
                        },
                        {
                            statusCode: 404,
                            body: '',
                        },
                    ],
                    contentSecurityPolicy: 'sandbox allow-scripts',
                },
            );
        } finally {
            await rm(root, {
                recursive: true,
                force: true,
            });
        }
    });
});
