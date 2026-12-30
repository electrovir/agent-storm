// cspell:word dbus freedesktop

import {currentOperatingSystem, OperatingSystem} from '@augment-vir/node';
import {type AnyDuration} from 'date-vir';
import {dirname} from 'node:path';
import {pathToFileURL} from 'node:url';
import {checkValidShape, defineShape, unknownShape} from 'object-shape-tester';
import {runCommand} from './run-command.js';

/** What each operating system's file manager is called, for UI labels. */
const fileManagerNames: Readonly<Record<OperatingSystem, string>> = {
    [OperatingSystem.Mac]: 'Finder',
    [OperatingSystem.Linux]: 'file manager',
    [OperatingSystem.Windows]: 'File Explorer',
};

/**
 * What this machine's file manager is called, such as Finder.
 *
 * @category Util
 */
export const currentFileManagerName = fileManagerNames[currentOperatingSystem];

const revealTimeout = {
    seconds: 10,
} as const satisfies AnyDuration;

const spawnErrorShape = defineShape({
    code: unknownShape(),
});

const revealFunctions: Readonly<Record<OperatingSystem, (path: string) => Promise<void>>> = {
    async [OperatingSystem.Mac](path) {
        await runCommand(
            'open',
            [
                '-R',
                path,
            ],
            {
                timeout: revealTimeout,
            },
        );
    },
    async [OperatingSystem.Linux](path) {
        try {
            /** The freedesktop.org file manager interface, which selects the item in its folder. */
            await runCommand(
                'dbus-send',
                [
                    '--session',
                    '--print-reply',
                    '--dest=org.freedesktop.FileManager1',
                    '--type=method_call',
                    '/org/freedesktop/FileManager1',
                    'org.freedesktop.FileManager1.ShowItems',
                    /** `dbus-send` splits array items on commas. */
                    `array:string:${pathToFileURL(path).href.replaceAll(',', '%2C')}`,
                    'string:',
                ],
                {
                    timeout: revealTimeout,
                },
            );
        } catch {
            /** `xdg-open` can't select an item, so this falls back to opening its parent folder. */
            await runCommand(
                'xdg-open',
                [
                    dirname(path),
                ],
                {
                    timeout: revealTimeout,
                },
            );
        }
    },
    async [OperatingSystem.Windows](path) {
        try {
            await runCommand(
                'explorer.exe',
                [
                    `/select,"${path}"`,
                ],
                {
                    timeout: revealTimeout,
                    /**
                     * Node would escape the quotes for the C runtime's parser, which Explorer doesn't
                     * use.
                     */
                    windowsVerbatimArguments: true,
                },
            );
        } catch (error) {
            /** Explorer exits with code 1 even after it opens the window. */
            if (!checkValidShape(error, spawnErrorShape) || error.code !== 1) {
                throw error;
            }
        }
    },
};

/**
 * Shows a file or folder in this machine's file manager.
 *
 * @category Util
 */
export async function revealInFileManager(path: string) {
    await revealFunctions[currentOperatingSystem](path);
}
