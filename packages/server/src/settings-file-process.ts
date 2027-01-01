/**
 * The child process side of `runSettingsFileInProcess`: runs the TS or JS settings file it's sent
 * the path of, then sends back the file's export or why it failed.
 */

import {assertWrap} from '@augment-vir/assert';
import {extractErrorMessage} from '@augment-vir/common';
import {parseConfigContents} from 'config-vir';
import {type SettingsFileProcessMessage} from './settings-file.js';

/** Exits once the message is out, even if the settings file left something running. */
function sendAndExit(message: Readonly<SettingsFileProcessMessage>) {
    process.send?.(message, undefined, undefined, () => {
        process.exit();
    });
}

/**
 * A forked child outlives the server, so a settings file that never settles while it holds a timer
 * or socket open would otherwise leave this process running.
 */
process.once('disconnect', () => {
    process.exit();
});

process.once('message', async (path) => {
    /**
     * The `disconnect` listener holds the channel open, so without this a settings file that never
     * settles and holds nothing open would keep this process alive forever.
     */
    process.channel?.unref();
    try {
        sendAndExit({
            parsed: await parseConfigContents({
                configPath: assertWrap.isString(path),
            }),
        });
    } catch (error) {
        sendAndExit({
            errorMessage: extractErrorMessage(error),
        });
    }
});
