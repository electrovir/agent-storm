import {assertWrap} from '@augment-vir/assert';
import {runCommand} from 'agent-storm-util';
import {convertDuration} from 'date-vir';
import {defineShape, parseJsonWithShape} from 'object-shape-tester';
import {isNewerVersion} from './codex-models.js';
import {type ProviderAdapter} from './provider-session.js';

const npmLatestVersionShape = defineShape({
    version: '',
});

/** The version of the `codex` the server's `PATH` finds, which is the one Agent Storm runs. */
async function readInstalledCodexVersion() {
    const {stdout} = await runCommand(
        'codex',
        [
            '--version',
        ],
        {
            timeout: {
                seconds: 10,
            },
        },
    );
    return assertWrap.isDefined(
        /^codex-cli (\S+)$/.exec(stdout.trim())?.[1],
        `Codex printed no version: '${stdout.trim()}'.`,
    );
}

async function readLatestCodexVersion() {
    /**
     * Not GitHub's releases API, which Codex itself checks: it allows 60 anonymous requests an
     * hour.
     */
    const response = await fetch('https://registry.npmjs.org/@openai/codex/latest', {
        signal: AbortSignal.timeout(
            convertDuration(
                {
                    seconds: 10,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds,
        ),
    });
    if (!response.ok) {
        throw new Error(`Looking up the latest Codex version failed: HTTP ${response.status}.`);
    }
    return parseJsonWithShape(await response.text(), npmLatestVersionShape, {
        allowExtraKeys: true,
    }).version;
}

/** The numbers of a version's release part, ignoring a prerelease suffix like `-alpha.1`. */
export function parseVersionNumbers(version: string) {
    return (version.split('-')[0] || '').split('.').map(Number);
}

/** Runs `codex update`, which updates through whichever installer Codex came from. */
export const codexCliUpdater: NonNullable<ProviderAdapter['cliUpdater']> = {
    async findUpdate() {
        const [
            installedVersion,
            latestVersion,
        ] = await Promise.all([
            readInstalledCodexVersion(),
            readLatestCodexVersion(),
        ]);
        return isNewerVersion({
            version: parseVersionNumbers(latestVersion),
            than: parseVersionNumbers(installedVersion),
        })
            ? {
                  installedVersion,
                  latestVersion,
              }
            : undefined;
    },
    async update() {
        await runCommand(
            'codex',
            [
                'update',
            ],
            {
                timeout: {
                    minutes: 5,
                },
                /**
                 * `execFile` otherwise leaves stdin open, where a prompt would wait out the
                 * timeout.
                 */
                stdin: '',
            },
        );
    },
};
