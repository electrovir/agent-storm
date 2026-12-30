import {
    awaitedFind,
    awaitedForEach,
    extractErrorMessage,
    log,
    wait,
    wrapPromiseInTimeout,
} from '@augment-vir/common';
import {runCommand} from 'agent-storm-util';
import {calculateRelativeDate, getNowInUtcTimezone, toUtcIsoString} from 'date-vir';
import {mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {dirname, join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {checkValidShape, defineShape, parseJsonWithShape} from 'object-shape-tester';
import {type ClaudeSessionStore} from '../claude-session-store.js';
import {
    bundledSdkUrl,
    createClaudeProvider,
    findClaudeExecutable,
    sdkPackage,
} from './claude-provider.js';
import {compareVersions, isNewerVersion} from './version.js';

const packageVersionShape = defineShape({
    version: '',
});
const outdatedShape = defineShape({
    [sdkPackage]: {
        wanted: '',
    },
});
const npmResultShape = defineShape({
    code: 1,
    stdout: '',
});
const stableVersion = /^\d+\.\d+\.\d+$/;

/** Anything else, such as an unfinished install's folder, has no parts and so sorts oldest. */
function toVersionParts(version: string) {
    return stableVersion.test(version) ? version.split('.').map(Number) : [];
}

export function isNewerClaudeSdk({
    version,
    installed,
}: Readonly<{version: string; installed: string}>) {
    return (
        stableVersion.test(version) &&
        isNewerVersion({
            version: toVersionParts(version),
            than: toVersionParts(installed),
        })
    );
}

/**
 * Keeps npm from installing a third-party version published in the last few days, while Anthropic's
 * own packages install right away. Passes nothing when the user's npm config already sets a
 * cutoff.
 */
async function readReleaseAgeArgs(options: Readonly<Parameters<typeof runCommand>[2]>) {
    async function readConfig(key: string) {
        return (
            await runCommand(
                'npm',
                [
                    'config',
                    'get',
                    key,
                ],
                options,
            )
        ).stdout.trim();
    }

    /** Set by the user's `before`, or derived by some npm versions from `min-release-age`. */
    if ((await readConfig('before')) !== 'null') {
        return [];
    }
    const userDays = Number(await readConfig('min-release-age')) || 0;
    return [
        /** Npm older than 11.10 ignores `min-release-age`, so this passes a date instead. */
        `--before=${toUtcIsoString(
            calculateRelativeDate(getNowInUtcTimezone(), {
                days: -Math.max(5, userDays),
            }),
        )}`,
        /** A user who chose their own age keeps their own exclusions too. */
        ...(userDays
            ? []
            : [
                  '--min-release-age-exclude=@anthropic-ai/*',
              ]),
    ];
}

async function installNewerSdk({
    dir,
    installed,
    failedVersion,
}: Readonly<{dir: string; installed: string; failedVersion: string}>) {
    await mkdir(dir, {
        recursive: true,
    });
    const staging = await mkdtemp(join(dir, 'install-'));
    const options = {
        cwd: staging,
        shell: process.platform === 'win32',
        timeout: {
            minutes: 5,
        },
    } as const;
    try {
        await writeFile(
            join(staging, 'package.json'),
            JSON.stringify({
                private: true,
                dependencies: {
                    [sdkPackage]: 'latest',
                },
            }),
        );
        const releaseAgeArgs = await readReleaseAgeArgs(options);
        const {stdout} = await runCommand(
            'npm',
            [
                'outdated',
                '--prefix',
                '.',
                '--json',
                '--long',
                '--fetch-retries=0',
                ...releaseAgeArgs,
            ],
            options,
        ).catch((error: unknown) => {
            /** Npm exits with 1 when it finds an update. */
            if (checkValidShape(error, npmResultShape) && error.code === 1) {
                return error;
            }
            throw error;
        });
        const version = parseJsonWithShape(stdout, outdatedShape)[sdkPackage].wanted;
        if (
            version === failedVersion ||
            !isNewerClaudeSdk({
                version,
                installed,
            })
        ) {
            return undefined;
        }
        await wait({
            seconds: 1,
        });
        await runCommand(
            'npm',
            [
                'install',
                '--prefix',
                '.',
                '--ignore-scripts',
                '--no-save',
                '--no-audit',
                '--no-fund',
                '--include=optional',
                '--fetch-retries=0',
                ...releaseAgeArgs,
                `${sdkPackage}@${version}`,
            ],
            options,
        );
        await rename(staging, join(dir, version));
        return version;
    } finally {
        await rm(staging, {
            force: true,
            recursive: true,
        });
    }
}

/** Each SDK has its own module URL so running sessions can finish with the SDK that started them. */
export async function openClaudeSdk({
    dataDir,
    sessionStore,
    tempDir,
}: Readonly<{
    dataDir: string;
    sessionStore: ClaudeSessionStore;
    tempDir: string;
}>) {
    const dir = join(dataDir, 'claude-sdk');
    const bundled = parseJsonWithShape(
        await readFile(join(dirname(fileURLToPath(bundledSdkUrl)), 'package.json'), 'utf8'),
        packageVersionShape,
    );
    const active: {
        version: string;
        provider: Awaited<ReturnType<typeof createClaudeProvider>> | undefined;
        /** Skipped until a restart or a newer version, so a broken SDK isn't downloaded repeatedly. */
        failedVersion: string;
    } = {
        version: bundled.version,
        provider: undefined,
        failedVersion: '',
    };

    function removeSdk(version: string) {
        return rm(join(dir, version), {
            force: true,
            recursive: true,
        }).catch(() => undefined);
    }

    async function activate({version, isNew}: Readonly<{version: string; isNew: boolean}>) {
        const path = join(dir, version);
        try {
            const sdkUrl = pathToFileURL(
                createRequire(import.meta.url).resolve(join(path, 'node_modules', sdkPackage)),
            ).href;
            const executablePath = findClaudeExecutable(sdkUrl);
            if (!executablePath) {
                throw new Error('Claude SDK is missing its native executable.');
            }
            const provider = await createClaudeProvider(sessionStore, {
                sdkUrl,
                executablePath,
            });
            if (isNew) {
                await wrapPromiseInTimeout(
                    {
                        seconds: 30,
                    },
                    provider.listModels({
                        cwd: tempDir,
                        env: undefined,
                    }),
                );
            }
            active.version = version;
            active.provider = provider;
            return true;
        } catch (error) {
            log.warning(
                `Could not start Claude SDK ${version}. Keeping ${active.version}. ${extractErrorMessage(error)}`,
            );
            if (isNew) {
                active.failedVersion = version;
                await removeSdk(version);
            }
            return false;
        }
    }

    /** Includes unfinished installs, which a restart partway through one leaves behind. */
    const folderNames = (await readdir(dir).catch(() => [])).toSorted((first, second) => {
        return compareVersions({
            version: toVersionParts(second),
            than: toVersionParts(first),
        });
    });
    const savedVersion = await awaitedFind(folderNames, (version) => {
        return (
            isNewerClaudeSdk({
                version,
                installed: active.version,
            }) &&
            activate({
                version,
                isNew: false,
            })
        );
    });
    const cleanup = awaitedForEach(
        folderNames.filter((version) => version !== savedVersion),
        removeSdk,
    );

    active.provider ||= await createClaudeProvider(sessionStore);
    return {
        provider: active.provider,
        async update() {
            /** Renaming a fresh install into place can fail while its old version directory exists. */
            await cleanup;
            const version = await installNewerSdk({
                dir,
                installed: active.version,
                failedVersion: active.failedVersion,
            });
            if (!version) {
                return undefined;
            }

            await activate({
                version,
                isNew: true,
            });
            return active.version === version ? active.provider : undefined;
        },
    };
}
