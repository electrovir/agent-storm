import {assertWrap} from '@augment-vir/assert';
import {awaitedForEach} from '@augment-vir/common';
import {readPackageJson} from '@augment-vir/node';
import {runTypedoc} from '@virmator/docs';
import {defineConfig} from '@virmator/frontend/configs/vite.config.base.js';
import {readdir} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {type TypeDocOptions} from 'typedoc';
import {type Plugin} from 'vite';
import {type DocPackage} from '../src/util/doc-packages.js';

const packagesDir = resolve(import.meta.dirname, '..', '..');

/** Every workspace package that's published to npm, which is every package with docs to host. */
async function readDocPackages() {
    const packageDirs = await readdir(packagesDir, {
        withFileTypes: true,
    });
    const docPackages = await Promise.all(
        packageDirs
            .filter((packageDir) => packageDir.isDirectory())
            .map(async ({name: dirName}): Promise<DocPackage | undefined> => {
                const packageJson = await readPackageJson(join(packagesDir, dirName));
                if (packageJson.private) {
                    return undefined;
                }
                return {
                    name: assertWrap.isString(packageJson.name),
                    description: packageJson.description || '',
                    dirName,
                };
            }),
    );
    return docPackages.filter((docPackage) => !!docPackage);
}

/**
 * Builds each package's TypeDoc site into `docs/<dirName>/` of the build output, after the pages
 * are bundled so Vite's `emptyOutDir` doesn't wipe them.
 */
function typedocPlugin({
    docPackages,
    outDir,
    basePath,
}: Readonly<{
    docPackages: ReadonlyArray<Readonly<DocPackage>>;
    outDir: string;
    basePath: string;
}>): Plugin {
    return {
        name: 'agent-storm-typedoc',
        apply: 'build',
        async closeBundle() {
            /** TypeDoc runs one at a time because each run loads a whole TypeScript program. */
            await awaitedForEach(docPackages, async (docPackage) => {
                const packageDir = join(packagesDir, docPackage.dirName);
                const {typeDocConfig}: {typeDocConfig?: Partial<TypeDocOptions> | undefined} =
                    await import(
                        pathToFileURL(join(packageDir, 'configs', 'typedoc.config.ts')).href
                    );
                await runTypedoc({
                    packageDir,
                    config: {
                        ...assertWrap.isDefined(typeDocConfig),
                        out: join(outDir, 'docs', docPackage.dirName),
                        navigationLinks: {
                            'Agent Storm': basePath,
                            Docs: `${basePath}docs/`,
                        },
                    },
                });
            });
        },
    };
}

export default defineConfig(
    {
        forGitHubPages: true,
        packageDirPath: resolve(import.meta.dirname, '..'),
    },
    async (baseConfig, basePaths) => {
        const docPackages = await readDocPackages();
        const outDir = join(basePaths.cwd, 'dist-pages');
        /** Virmator's GitHub Pages base path has no trailing slash. */
        const basePath = `${(baseConfig.base || '/').replace(/\/$/, '')}/`;

        return {
            ...baseConfig,
            base: basePath,
            build: {
                ...baseConfig.build,
                outDir,
                rollupOptions: {
                    ...baseConfig.build?.rollupOptions,
                    input: {
                        main: join(basePaths.srcDir, 'index.html'),
                        docs: join(basePaths.srcDir, 'docs', 'index.html'),
                    },
                },
            },
            define: {
                ...baseConfig.define,
                VITE_DOC_PACKAGES: JSON.stringify(docPackages),
            },
            plugins: [
                ...(baseConfig.plugins || []),
                typedocPlugin({
                    docPackages,
                    outDir,
                    basePath,
                }),
            ],
        };
    },
);
