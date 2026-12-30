import {agentStormConfigShape} from '@agent-storm/config';
import {type PluginServerHost} from '@agent-storm/core/server';
import {assertWrap, check} from '@augment-vir/assert';
import {removeDuplicates, type PartialWithUndefined} from '@augment-vir/common';
import {assertFolderTrusted, runCommand, saveFolderTrust} from 'agent-storm-util';
import {convertDuration} from 'date-vir';
import {stat} from 'node:fs/promises';
import {basename, join, resolve} from 'node:path';
import {assertValidShape} from 'object-shape-tester';
import {BotUpdateStep} from '../bots-api.js';
import {readRepoConfig} from './bot-discovery.js';
import {type BotInstallation} from './bots-storage.js';

export function restoreInstallation(installation: Readonly<BotInstallation>) {
    if (installation.setupError && !installation.installed.length) {
        return {
            ...installation,
            setupError: undefined,
            lastAttemptAt: 0,
            isAutoUpdateEnabled: false,
        };
    }
    return installation;
}

export function needsDailyUpdate(installation: Readonly<BotInstallation>, now: number) {
    return (
        installation.isAutoUpdateEnabled &&
        now - installation.lastAttemptAt >=
            convertDuration(
                {
                    days: 1,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds
    );
}

export function findBotCandidates({
    discovered,
    listed,
    configured,
}: Readonly<
    {
        discovered: ReadonlyArray<string>;
    } & PartialWithUndefined<{
        listed: ReadonlyArray<string>;
        configured: ReadonlyArray<string>;
    }>
>) {
    const candidates = listed
        ? [
              ...listed,
              ...discovered.filter((name) => configured && !configured.includes(name)),
          ]
        : discovered;
    return removeDuplicates(candidates).map((name) => {
        return {
            name,
            error:
                listed && !listed.includes(name)
                    ? 'The default branch did not list this bot.'
                    : undefined,
        };
    });
}

export function parseBotRemote({
    origin,
    folder,
}: Readonly<{
    origin: string;
    folder: string;
}>) {
    const address = origin
        .trim()
        .replace(/\/$/, '')
        .replace(/\.git$/, '');
    const url = address.includes('://') ? URL.parse(address) : undefined;
    const scp = url ? undefined : /^(?:[^@/]+@)?([^/:]+):(.+)$/.exec(address);
    const host = (url?.host || scp?.[1] || '').toLowerCase();
    const path = url?.pathname || scp?.[2] || address;
    const name = basename(path);
    const key = host
        ? [
              host,
              path.replace(/^\/+/, ''),
          ].join('/')
        : resolve(folder, path);
    return {
        key: host === 'github.com' ? key.toLowerCase() : key,
        name,
    };
}

async function readOrigin(folder: string) {
    const {stdout} = await runCommand(
        'git',
        [
            'remote',
            'get-url',
            'origin',
        ],
        {
            cwd: folder,
            /** Git translates its errors, which `migrateBotIds` reads. */
            env: {
                ...process.env,
                LC_ALL: 'C',
            },
            timeout: {
                seconds: 10,
            },
        },
    );
    return stdout.trim();
}

export async function readBotRemote(folder: string) {
    const origin = await readOrigin(folder);
    return parseBotRemote({
        origin,
        folder,
    });
}

/** Thrown when an update fails before it changed the bot checkout, so the old checkout still runs. */
export class BotCheckoutUnchangedError extends Error {
    public override readonly name = 'BotCheckoutUnchangedError';
}

export async function prepareBotCheckout({
    repoPath,
    sourcePath,
    checkout,
    loadSettings,
    readConfigFileFresh,
    isInstall,
    onStep,
}: Readonly<{
    repoPath: string;
    sourcePath: string;
    checkout: string;
    loadSettings: PluginServerHost['loadSettings'];
    readConfigFileFresh: PluginServerHost['readConfigFileFresh'];
    isInstall: boolean;
    onStep: (step: BotUpdateStep) => void;
}>) {
    await assertFolderTrusted(repoPath);
    const options = {
        timeout: {
            minutes: 10,
        },
        env: {
            ...process.env,
            GIT_TERMINAL_PROMPT: '0',
        },
    };
    if (await stat(join(checkout, '.git')).catch(() => undefined)) {
        if (!isInstall) {
            await assertFolderTrusted(checkout);
        }
        onStep(BotUpdateStep.Pulling);
        try {
            await runCommand(
                'git',
                [
                    'pull',
                    '--ff-only',
                ],
                {
                    ...options,
                    cwd: checkout,
                },
            );
        } catch {
            throw new BotCheckoutUnchangedError(
                'Could not fast-forward the bot checkout. Check its origin and local changes.',
            );
        }
    } else {
        if (!isInstall) {
            throw new Error('The bot checkout is missing. Install it again.');
        }
        await assertFolderTrusted(sourcePath);
        onStep(BotUpdateStep.Cloning);
        try {
            await runCommand(
                'git',
                [
                    'clone',
                    '--single-branch',
                    '--no-tags',
                    '--',
                    await readOrigin(sourcePath),
                    checkout,
                ],
                {
                    ...options,
                    cwd: sourcePath,
                },
            );
        } catch {
            throw new Error(
                'Could not clone the default branch. Check the repo’s origin and Git access.',
            );
        }
    }
    if (isInstall) {
        await saveFolderTrust({
            folder: checkout,
            isTrusted: true,
        });
    }
    const settings = await loadSettings();
    const config = assertWrap.isDefined(
        await readRepoConfig(checkout),
        'No bot config on the default branch.',
    );
    async function readSetupCommand() {
        const parsed: unknown = await readConfigFileFresh(config.configPath);
        assertValidShape(parsed, agentStormConfigShape);
        return parsed.postWorktreeCmd?.trim();
    }
    const command =
        settings.folderPostWorktreeCmds.find((entry) => entry.folder === repoPath)
            ?.postWorktreeCmd ||
        (await readSetupCommand()) ||
        settings.postWorktreeCmd;
    if (command) {
        onStep(BotUpdateStep.RunningSetup);
        try {
            await runCommand(
                process.env.SHELL || '/bin/sh',
                [
                    '-lic',
                    command,
                ],
                {
                    ...options,
                    cwd: checkout,
                    maxBuffer: 16 * 1024 * 1024,
                },
            );
        } catch (error) {
            const code = check.hasKey(error, 'code') ? error.code : undefined;
            throw new Error(
                code === 127
                    ? 'Worktree setup failed. A command was not found in your login shell.'
                    : check.isNumber(code)
                      ? `Worktree setup failed with exit code ${code}.`
                      : 'Worktree setup failed. Check the post-worktree command.',
                {
                    cause: error,
                },
            );
        }
    }
}
