import {defineConfig} from '@virmator/frontend/configs/vite.config.base.js';
import {readdir, rm, stat, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {promisify} from 'node:util';
import {brotliCompress} from 'node:zlib';
import {type Plugin} from 'vite';

/** Where a build puts its hashed files. Vite's default, which the server caches forever. */
const assetsDirName = 'assets';

/**
 * Writes a brotli copy beside each hashed JS and CSS file, at the highest quality. The server's
 * `@fastify/static` serves it in place of compressing on the fly, which only uses a fast, low
 * quality. A watch rebuild keeps a file's name while its contents are unchanged, so only new files
 * get compressed again.
 */
function precompressPlugin(): Plugin {
    return {
        name: 'agent-storm-precompress',
        async writeBundle({dir}, bundle) {
            if (!dir) {
                return;
            }
            await Promise.all(
                Object.values(bundle)
                    .filter((output) => {
                        return (
                            output.fileName.startsWith(`${assetsDirName}/`) &&
                            /\.(js|css)$/.test(output.fileName)
                        );
                    })
                    .map(async (output) => {
                        const filePath = join(dir, output.fileName);
                        if (await stat(`${filePath}.br`).catch(() => undefined)) {
                            return;
                        }
                        await writeFile(
                            `${filePath}.br`,
                            await promisify(brotliCompress)(
                                output.type === 'chunk' ? output.code : output.source,
                            ),
                        );
                    }),
            );
        },
    };
}

/**
 * Deletes the hashed files the latest build no longer has. The out dir isn't emptied before each
 * build, so a page loaded mid-rebuild still gets the previous build's files instead of a 404.
 */
function pruneAssetsPlugin(): Plugin {
    return {
        name: 'agent-storm-prune-assets',
        async writeBundle({dir}, bundle) {
            if (!dir) {
                return;
            }
            const assetsDir = join(dir, assetsDirName);
            const fileNames = await readdir(assetsDir).catch(() => []);
            await Promise.all(
                fileNames
                    .filter((fileName) => {
                        return !(`${assetsDirName}/${fileName.replace(/\.br$/, '')}` in bundle);
                    })
                    .map(async (fileName) => {
                        await rm(join(assetsDir, fileName), {
                            force: true,
                        });
                    }),
            );
        },
    };
}

/**
 * Lists every file the build puts in the assets dir in a `<meta name="agent-storm-assets">` tag in
 * the page. `www-static/service-worker.js` caches them all before it serves the page from its
 * cache, and drops cached files the list no longer has.
 */
function assetListPlugin(): Plugin {
    return {
        name: 'agent-storm-asset-list',
        transformIndexHtml: {
            order: 'post',
            handler(html, {bundle}) {
                if (!bundle) {
                    return;
                }
                return [
                    {
                        tag: 'meta',
                        attrs: {
                            name: 'agent-storm-assets',
                            content: Object.keys(bundle)
                                .filter((fileName) => fileName.startsWith(`${assetsDirName}/`))
                                .map((fileName) => `/${fileName}`)
                                .join(' '),
                        },
                        injectTo: 'head',
                    },
                ];
            },
        },
    };
}

/**
 * Rebuilds when a file in the public dir changes. Each build copies the public dir, but a watch
 * build only watches the files the bundle imports.
 */
function watchPublicDirPlugin(publicDir: string): Plugin {
    return {
        name: 'agent-storm-watch-public-dir',
        async buildStart() {
            const entries = await readdir(publicDir, {
                recursive: true,
                withFileTypes: true,
            });
            entries
                .filter((entry) => entry.isFile())
                .forEach((entry) => this.addWatchFile(join(entry.parentPath, entry.name)));
        },
    };
}

export default defineConfig(
    {
        forGitHubPages: true,
        packageDirPath: resolve(import.meta.dirname, '..'),
    },
    (baseConfig, basePaths) => {
        return {
            ...baseConfig,
            build: {
                ...baseConfig.build,
                /** `start.script.ts` sets this to the folder the server serves while running. */
                outDir: process.env.AGENT_STORM_FRONTEND_DIR || basePaths.outDir,
                emptyOutDir: false,
                /** Keeps `index.css` as written, with the font licenses it carries. */
                cssMinify: false,
            },
            worker: {
                ...baseConfig.worker,
                /**
                 * Vite bundles workers as `iife` by default, which can't hold the top-level `await` in
                 * `@augment-vir/common`. Workers are created with `type: 'module'` anyway.
                 */
                format: 'es',
            },
            plugins: [
                ...(baseConfig.plugins || []),
                precompressPlugin(),
                pruneAssetsPlugin(),
                assetListPlugin(),
                watchPublicDirPlugin(basePaths.staticDir),
            ],
        };
    },
);
