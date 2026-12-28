// cspell:words userconfig

import {daemonProtocolVersion} from '@agent-storm/server/src/daemon/protocol.js';
import {daemonScriptPath, monorepoRoot} from '@agent-storm/server/src/file-paths.js';
import {releaseBuildGlobalName} from '@agent-storm/server/src/release-build.js';
import {extractExtension, log} from '@augment-vir/common';
import {runShellCommand} from '@augment-vir/node';
import {
    releaseAssetName,
    ReleaseDir,
    writeReleaseCoreVersion,
    writeReleaseDaemonProtocolVersion,
} from 'agent-storm';
import {build, type Plugin} from 'esbuild';
import {cp, mkdir, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {assertValidShape, defineShape} from 'object-shape-tester';
import {
    buildBuiltInPlugins,
    nodeRequireBanner,
    sqliteWorkerSourcePath,
} from './built-in-plugin-build.js';

/**
 * Builds a release into `dist-release/`: the frontend, the server and the scripts it spawns bundled
 * into plain JavaScript, each built-in plugin's folder, and a `package.json` listing the
 * dependencies the bundles leave out: the native node-pty and better-sqlite3, and the Claude Agent
 * SDK, which runs a platform-specific Claude Code binary. Then packs it into `dist-release-asset/`,
 * ready to attach to a GitHub release.
 */

const releaseDir = resolve(monorepoRoot, 'dist-release');
const assetDir = resolve(monorepoRoot, 'dist-release-asset');
const serverOutDir = resolve(releaseDir, ReleaseDir.Server);
const serverSourceDir = resolve(monorepoRoot, 'packages', 'server', 'src');

const packageVersionShape = defineShape({
    version: '',
});

async function readPackageVersion(packageDir: string) {
    const packageJson: unknown = JSON.parse(
        await readFile(resolve(packageDir, 'package.json'), 'utf8'),
    );
    assertValidShape(packageJson, packageVersionShape);
    return packageJson.version;
}

/** The release the current checkout builds, from its git tags and commit. */
async function readReleaseBuild() {
    const [
        versionOutput,
        commitOutput,
    ] = await Promise.all([
        runShellCommand('git describe --tags --always', {
            cwd: monorepoRoot,
            rejectOnError: true,
        }),
        runShellCommand('git rev-parse HEAD', {
            cwd: monorepoRoot,
            rejectOnError: true,
        }),
    ]);
    return {
        version: versionOutput.stdout.trim(),
        commit: commitOutput.stdout.trim(),
    };
}

/**
 * Keeps `forge-adapter`'s index in the bundle by ignoring its package's `sideEffects: false`.
 * Esbuild wraps a module that a dynamic `import()` reaches in a function that runs on first use,
 * and calls it from each file that imports the module. `forge-adapter` imports its token readers
 * dynamically, and they import its `ForgeType`, so `ForgeType` is wrapped. `update-vir` imports it
 * through `forge-adapter`'s index, which esbuild drops as unused along with the only call, leaving
 * `ForgeType` undefined when `update-vir` reads it at startup.
 */
function createForgeAdapterIndexPlugin(): Plugin {
    const ownResolve = Symbol.for('agent-storm-forge-adapter-index');
    return {
        name: 'agent-storm-forge-adapter-index',
        setup(pluginBuild) {
            pluginBuild.onResolve(
                {
                    filter: /^forge-adapter$/,
                },
                async ({path, kind, importer, resolveDir, pluginData}) => {
                    if (pluginData === ownResolve) {
                        return undefined;
                    }
                    return {
                        ...(await pluginBuild.resolve(path, {
                            kind,
                            importer,
                            resolveDir,
                            pluginData: ownResolve,
                        })),
                        sideEffects: true,
                    };
                },
            );
        },
    };
}

/**
 * Throws when Node can't parse the bundle, or when the bundle never calls one of the functions that
 * esbuild wraps its lazily loaded modules in, which leaves that module's exports `undefined`.
 */
async function assertValidBundle(bundlePath: string) {
    await runShellCommand(`node --check ${JSON.stringify(bundlePath)}`, {
        rejectOnError: true,
    });
    const bundle = await readFile(bundlePath, 'utf8');
    const calledNames = new Set(bundle.match(/\binit_[\w$]+(?=\(\))/g));
    const neverCalledNames = (bundle.match(/(?<=^var )init_[\w$]+(?= = __esm\()/gm) || []).filter(
        (initName) => !calledNames.has(initName),
    );
    if (neverCalledNames.length) {
        throw new Error(
            `${bundlePath} never loads these modules: ${neverCalledNames.join(', ')}. Esbuild leaves out a lazily loaded module's call when the module is only imported through a 'sideEffects: false' package's index. Keep that index in the bundle, as ${createForgeAdapterIndexPlugin.name} does.`,
        );
    }
}

const [
    nodePtyVersion,
    betterSqliteVersion,
    claudeAgentSdkVersion,
    coreVersion,
    releaseBuild,
] = await Promise.all([
    readPackageVersion(resolve(monorepoRoot, 'node_modules', 'node-pty')),
    readPackageVersion(resolve(monorepoRoot, 'node_modules', 'better-sqlite3')),
    readPackageVersion(resolve(monorepoRoot, 'node_modules', '@anthropic-ai', 'claude-agent-sdk')),
    readPackageVersion(resolve(monorepoRoot, 'packages', 'core')),
    readReleaseBuild(),
]);

await Promise.all(
    [
        releaseDir,
        assetDir,
    ].map(async (dir) => {
        await rm(dir, {
            recursive: true,
            force: true,
        });
    }),
);

/**
 * Vite refuses a second build of this project while the running app's watch build holds its lock.
 * This build writes only to the release folder, so the two never collide.
 */
await runShellCommand(
    `npx vite build --config configs/vite.config.ts --outDir ${JSON.stringify(resolve(releaseDir, ReleaseDir.Frontend))} --emptyOutDir --bypass-lock`,
    {
        cwd: resolve(monorepoRoot, 'packages', 'frontend'),
        env: {
            ...process.env,
            /** Node can't strip types from virmator's `.ts` base config inside `node_modules`. */
            NODE_OPTIONS: '--import tsx',
            /** Virmator's config serves from a GitHub Pages subpath when `CI` is set. */
            CI: '',
            /** Without a backend port, the frontend talks to the server that served it. */
            BACKEND_PORT: '',
        },
        rejectOnError: true,
        hookUpToConsole: true,
    },
);

await build({
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    external: [
        'node-pty',
        'better-sqlite3',
        /**
         * `@rest-vir/host`'s index re-exports its test helpers, which reach Playwright through
         * `@augment-vir/test`. The server never calls them, so they're dropped from the bundle, but
         * esbuild still has to resolve them first and can't resolve Playwright's optional imports.
         */
        'playwright-core',
        'chromium-bidi',
    ],
    define: {
        [releaseBuildGlobalName]: JSON.stringify(releaseBuild),
    },
    logLevel: 'warning',
    entryPoints: [
        resolve(serverSourceDir, 'index.ts'),
        resolve(serverSourceDir, 'launcher', 'launcher.ts'),
        daemonScriptPath,
        resolve(serverSourceDir, 'settings-file-worker.ts'),
        /** The users database runs its queries in this worker. */
        sqliteWorkerSourcePath,
    ],
    entryNames: '[name]',
    outdir: serverOutDir,
    banner: nodeRequireBanner,
    plugins: [
        createForgeAdapterIndexPlugin(),
    ],
});
await Promise.all(
    (await readdir(serverOutDir)).map(async (fileName) => {
        await assertValidBundle(resolve(serverOutDir, fileName));
    }),
);
if (
    !(await buildBuiltInPlugins({
        findOutDir(pluginId) {
            return resolve(releaseDir, ReleaseDir.Plugins, pluginId);
        },
    }))
) {
    throw new Error('A built-in plugin failed to build. Its errors are logged above.');
}
const markdownFileNames = (await readdir(serverSourceDir)).filter(
    (fileName) => extractExtension(fileName).extension === '.md',
);
await Promise.all([
    writeReleaseCoreVersion({
        releaseDir,
        coreVersion,
    }),
    writeReleaseDaemonProtocolVersion({
        releaseDir,
        daemonProtocolVersion,
    }),
    ...markdownFileNames.map(async (fileName) => {
        await cp(resolve(serverSourceDir, fileName), resolve(serverOutDir, fileName));
    }),
    cp(
        resolve(monorepoRoot, 'packages', 'common', 'prisma', 'migrations'),
        resolve(serverOutDir, 'migrations'),
        {
            recursive: true,
        },
    ),
    writeFile(
        resolve(releaseDir, 'package.json'),
        `${JSON.stringify(
            {
                name: 'agent-storm-release',
                private: true,
                type: 'module',
                dependencies: {
                    'node-pty': nodePtyVersion,
                    'better-sqlite3': betterSqliteVersion,
                    '@anthropic-ai/claude-agent-sdk': claudeAgentSdkVersion,
                },
            },
            undefined,
            4,
        )}\n`,
    ),
]);

/** The release folder is its own npm project, so npm doesn't read this repo's `.npmrc` there. */
await runShellCommand(
    `npm install --package-lock-only --ignore-scripts --userconfig=${JSON.stringify(resolve(monorepoRoot, '.npmrc'))}`,
    {
        cwd: releaseDir,
        rejectOnError: true,
        hookUpToConsole: true,
    },
);

await mkdir(assetDir);
/**
 * The tarball is named relative to `cwd`: GNU tar, which Git Bash puts first on Windows' `PATH`,
 * reads `D:\...` as a remote host named `D`. `-C` is only a folder, so a drive letter there is
 * fine.
 */
await runShellCommand(`tar -czf ${releaseAssetName} -C ${JSON.stringify(releaseDir)} .`, {
    cwd: assetDir,
    rejectOnError: true,
});

log.success(
    `Built Agent Storm ${releaseBuild.version} (${releaseBuild.commit}) into ${releaseDir} and ${assetDir}`,
);
