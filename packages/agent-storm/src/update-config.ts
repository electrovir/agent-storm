import {currentOperatingSystem, OperatingSystem} from '@augment-vir/node';
import {runCommand, versionsDir} from 'agent-storm-util';
import {join} from 'node:path';
import {ForgeType, getAssetDir, type ReleaseVersion, type UpdateConfig} from 'update-vir';
import {releaseAssetName} from './release-layout.js';
import {makeSpawnHelpersExecutable} from './spawn-helper.js';

/** Windows can only run `npm`, a `.cmd` script, through a shell. */
const needsShellForNpm = {
    [OperatingSystem.Linux]: false,
    [OperatingSystem.Mac]: false,
    [OperatingSystem.Windows]: true,
} satisfies Record<OperatingSystem, boolean>;

/**
 * How Agent Storm installs, activates, and rolls back its releases with `update-vir`.
 *
 * @category Internal
 */
export const agentStormUpdateConfig: UpdateConfig = {
    appName: 'Agent Storm',
    forge: {
        forgeType: ForgeType.Github,
        owner: 'electrovir',
        name: 'agent-storm',
    },
    publicKey:
        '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',
    versionsDir,
    assets: {
        app: releaseAssetName,
    },
    async afterUnpack({dir}) {
        await runCommand(
            'npm',
            [
                'ci',
                '--omit=dev',
            ],
            {
                cwd: dir,
                shell: needsShellForNpm[currentOperatingSystem],
                timeout: {
                    minutes: 10,
                },
            },
        );
        await makeSpawnHelpersExecutable(join(dir, 'node_modules', 'node-pty', 'prebuilds'));
    },
};

/**
 * Where an installed `version`'s bundled release is, the folder holding its `ReleaseDir` folders.
 * It only exists once `version` is installed.
 *
 * @category Util
 */
export function getReleaseDir(version: ReleaseVersion) {
    return getAssetDir({
        config: agentStormUpdateConfig,
        version,
        folder: 'app',
    });
}
