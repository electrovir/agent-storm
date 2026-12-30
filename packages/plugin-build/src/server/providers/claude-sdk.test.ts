import {assert} from '@augment-vir/assert';
import {wrapPromiseInTimeout} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import fsPromises, {mkdir, mkdtemp, readdir, rm, writeFile} from 'node:fs/promises';
import {registerHooks, syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mock} from 'node:test';
import {type ClaudeSessionStore} from '../claude-session-store.js';
import {bundledSdkUrl, sdkPackage} from './claude-provider.js';
import {isNewerClaudeSdk, openClaudeSdk} from './claude-sdk.js';

const sessionStore = {
    append() {
        return Promise.resolve();
    },
    load() {
        return Promise.resolve(null);
    },
    loadSubagentTranscripts() {
        return Promise.resolve(new Map());
    },
} satisfies ClaudeSessionStore;

describe(isNewerClaudeSdk.name, () => {
    it('accepts only newer stable versions', () => {
        assert.deepEquals(
            [
                '0.2.10',
                '0.3.8',
                '0.3.9',
                '0.3.10',
                '0.3.11-beta.1',
                '0.4.0',
                '1.3.10',
                '../0.3.10',
            ].filter((version) => {
                return isNewerClaudeSdk({
                    installed: '0.3.9',
                    version,
                });
            }),
            [
                '0.3.10',
                '0.4.0',
                '1.3.10',
            ],
        );
    });
});

describe(openClaudeSdk.name, () => {
    it('loads only the working saved SDK when it is newer than the bundled one', async () => {
        const dataDir = await mkdtemp(join(tmpdir(), 'agent-storm-claude-sdk-'));
        const nodeModules = join(dataDir, 'claude-sdk', '999.0.0', 'node_modules');
        const sdkDir = join(nodeModules, sdkPackage);
        const binaryPackage = `${sdkPackage}-${process.platform}-${process.arch}`;
        const binaryDir = join(nodeModules, binaryPackage);
        const binaryName = process.platform === 'win32' ? 'claude.exe' : 'claude';
        let bundledLoads = 0;
        const executableLookups: string[] = [];
        const hooks = registerHooks({
            resolve(specifier, context, nextResolve) {
                if (
                    specifier === `${binaryPackage}/${binaryName}` ||
                    specifier === `${binaryPackage}-musl/${binaryName}`
                ) {
                    executableLookups.push(specifier);
                }
                return nextResolve(specifier, context);
            },
            load(url, context, nextLoad) {
                if (url === bundledSdkUrl) {
                    bundledLoads++;
                }
                return nextLoad(url, context);
            },
        });
        try {
            await Promise.all(
                [
                    sdkDir,
                    binaryDir,
                ].map((dir) => {
                    return mkdir(dir, {
                        recursive: true,
                    });
                }),
            );
            await Promise.all([
                writeFile(join(sdkDir, 'package.json'), '{"main":"index.mjs"}'),
                writeFile(
                    join(sdkDir, 'index.mjs'),
                    'export function query() {} export function forkSession() { return {sessionId: "saved-sdk-session"}; }',
                ),
                writeFile(join(binaryDir, binaryName), ''),
            ]);

            const sdk = await openClaudeSdk({
                dataDir,
                sessionStore,
                tempDir: dataDir,
            });
            assert.deepEquals(
                {
                    sessionId: await sdk.provider.forkSession?.('original-session'),
                    bundledLoads,
                    executableLookups,
                },
                {
                    sessionId: 'saved-sdk-session',
                    bundledLoads: 0,
                    executableLookups: [
                        `${binaryPackage}/${binaryName}`,
                    ],
                },
            );
        } finally {
            hooks.deregister();
            await rm(dataDir, {
                recursive: true,
                force: true,
            });
        }
    });

    it('opens the provider while cleaning up old installs and waits for cleanup before updating', async () => {
        const dataDir = await mkdtemp(join(tmpdir(), 'agent-storm-claude-sdk-'));
        try {
            const sdkDir = join(dataDir, 'claude-sdk');
            await Promise.all(
                [
                    '999.0.0',
                    '0.0.1',
                    'install-unfinished',
                ].map(async (folderName) => {
                    await mkdir(join(sdkDir, folderName), {
                        recursive: true,
                    });
                }),
            );
            const allowRemoval = Promise.withResolvers<void>();
            const removeOriginal = rm;
            const removeInstall = mock.method(
                fsPromises,
                'rm',
                async (...args: Parameters<typeof rm>) => {
                    if (args[0] === join(sdkDir, '999.0.0')) {
                        await allowRemoval.promise;
                    }
                    await removeOriginal(...args);
                },
            );
            const updateError = new Error('Stopped the offline SDK update before running npm.');
            const createInstallDirectory = mock.method(fsPromises, 'mkdir', () => {
                return Promise.reject(updateError);
            });
            syncBuiltinESMExports();
            const opening = openClaudeSdk({
                dataDir,
                sessionStore,
                tempDir: dataDir,
            });
            try {
                const sdk = await wrapPromiseInTimeout(
                    {
                        seconds: 3,
                    },
                    opening,
                );
                assert.isDefined(sdk.provider);
                const updating = sdk.update().catch((error: unknown) => error);
                const directoriesCreatedBeforeCleanup = createInstallDirectory.mock.callCount();
                allowRemoval.resolve();
                assert.strictEquals(await updating, updateError);
                assert.strictEquals(directoriesCreatedBeforeCleanup, 0);
                assert.isEmpty(await readdir(sdkDir));
            } finally {
                allowRemoval.resolve();
                await opening.catch(() => undefined);
                removeInstall.mock.restore();
                createInstallDirectory.mock.restore();
                syncBuiltinESMExports();
            }
        } finally {
            await rm(dataDir, {
                recursive: true,
                force: true,
            });
        }
    });
});
