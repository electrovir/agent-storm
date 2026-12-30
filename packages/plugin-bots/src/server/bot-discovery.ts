import {
    agentStormCheckoutEnvVar,
    botCliCommand,
    botListShape,
} from '@agent-storm/bot/src/protocol.js';
import {agentStormConfigBaseName} from '@agent-storm/config';
import {type PluginServerHost} from '@agent-storm/core/server';
import {assert, assertWrap, check} from '@augment-vir/assert';
import {getObjectTypedKeys, getObjectTypedValues} from '@augment-vir/common';
import {runCommand} from 'agent-storm-util';
import {configFileParsers, deduceFileType, findConfigFile} from 'config-vir';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {dirname, resolve} from 'node:path';
import {assertValidShape, checkValidShape, defineShape, unknownShape} from 'object-shape-tester';

const repoConfigShape = defineShape({
    bots: unknownShape(),
});

const listedBotsShape = defineShape({});

function hashText(text: string) {
    return createHash('sha256').update(text).digest('hex');
}

/**
 * Stable across restarts and across copies of the repo, and safe as a file name and a route path.
 * `repoKey` is the repo's remote, as `readBotRemote` gives its `key`.
 */
export function createBotId({
    repoKey,
    name,
}: Readonly<{
    repoKey: string;
    name: string;
}>) {
    return hashText(`${repoKey}\0${name}`).slice(0, 16);
}

/** Same as {@link createBotId} for a repo. */
export function createRepoId(repoKey: string) {
    return hashText(repoKey).slice(0, 16);
}

/**
 * Undefined when the repo has no `.agent-storm/agent-storm.config` file with bots. `hash` covers
 * the config and the bot files it names by path, but not what those import. A TS or JS config's bot
 * names are unknown until its approved settings are available.
 */
export async function readRepoConfig(
    repoPath: string,
    loadFolderSettings?: PluginServerHost['loadFolderSettings'],
) {
    const configPath = await findConfigFile({
        directory: repoPath,
        baseName: agentStormConfigBaseName,
    });
    if (!configPath) {
        return undefined;
    }
    const contents = await readFile(configPath, 'utf8');
    /**
     * The file also holds folder settings, so it may have no bots. Only a JSON, YAML, or TOML one
     * can be checked here: reading a TS or JS one runs it, which waits for the user's approval.
     */
    const parser = configFileParsers[assertWrap.isDefined(deduceFileType(configPath))];
    const parseData = 'parseRawContents' in parser ? parser.parseRawContents : undefined;
    const data: unknown = parseData?.({
        rawContents: contents,
    });
    if (parseData && !checkValidShape(data, repoConfigShape)) {
        return undefined;
    }
    const listedBots =
        checkValidShape(data, repoConfigShape) && checkValidShape(data.bots, listedBotsShape)
            ? data.bots
            : {};
    const botFileReads = new Map<string, Promise<string | undefined>>();
    /** Resolved the way `@agent-storm/bot`'s `loadBot` imports them. */
    const botFiles = await Promise.all(
        getObjectTypedValues(listedBots)
            .filter(check.isString)
            .map(async (botPath) => {
                const path = resolve(dirname(configPath), botPath);
                const read =
                    botFileReads.get(path) || readFile(path, 'utf8').catch(() => undefined);
                botFileReads.set(path, read);
                return {
                    botPath,
                    contents: await read,
                };
            }),
    );
    const configuredBots = parseData
        ? listedBots
        : (await loadFolderSettings?.(repoPath))?.[0]?.bots;
    return {
        configPath,
        contents,
        botNames: configuredBots && getObjectTypedKeys(configuredBots).filter(check.isString),
        hash: hashText(
            JSON.stringify({
                contents,
                botFiles,
            }),
        ),
    };
}

/**
 * Runs the repo's own `agent-storm-bot --list`, which loads its config. `agentStormCheckoutPath` is
 * the checkout Agent Storm runs from, which each bot's `isAvailable` gets.
 */
export async function listRepoBots({
    repoPath,
    agentStormCheckoutPath,
}: Readonly<{
    repoPath: string;
    agentStormCheckoutPath: string | undefined;
}>) {
    const commandParts = botCliCommand.split(' ');
    assert.isLengthAtLeast(commandParts, 1);
    const [
        command,
        ...args
    ] = commandParts;
    const {stdout} = await runCommand(
        command,
        [
            ...args,
            '--list',
        ],
        {
            cwd: repoPath,
            env: {
                ...process.env,
                /** Node leaves out an undefined value, so a release also drops an inherited one. */
                [agentStormCheckoutEnvVar]: agentStormCheckoutPath,
            },
            timeout: {
                minutes: 1,
            },
        },
    );
    /** Anything the config logs while it loads comes before the list. */
    const lastLine = stdout.trim().split('\n').at(-1) || '';
    const list: unknown = JSON.parse(lastLine);
    assertValidShape(list, botListShape);
    return list;
}
