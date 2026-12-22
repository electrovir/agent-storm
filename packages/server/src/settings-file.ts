import {assertWrap} from '@augment-vir/assert';
import {configFileParsers, deduceFileType, parseConfigContents} from 'config-vir';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {Worker} from 'node:worker_threads';

export function hashText(text: string) {
    return createHash('sha256').update(text).digest('hex');
}

/**
 * Each TS or JS settings file is run once per text, so a change to a file it imports isn't seen
 * until its own text changes. A failed run is cached too, so it sticks until the file's text
 * changes.
 */
const executableSettingsCache = new Map<
    string,
    {
        contentHash: string;
        parsed: Promise<unknown>;
    }
>();

export function parseExecutableSettingsFile({
    path,
    contentHash,
}: Readonly<{
    path: string;
    contentHash: string;
}>) {
    const cached = executableSettingsCache.get(path);
    if (cached?.contentHash === contentHash) {
        return cached.parsed;
    }
    const parsed = runSettingsFileInWorker(path);
    executableSettingsCache.set(path, {
        contentHash,
        parsed,
    });
    return parsed;
}

/**
 * Runs a TS or JS settings file in a worker thread rather than the server's own. `tsx watch`
 * restarts the dev server whenever a file the server imported changes, and a settings file imports
 * files from its repo, so running one in the server restarted it on every edit in a watched repo.
 */
export function runSettingsFileInWorker(path: string) {
    return new Promise<unknown>((resolvePromise, reject) => {
        const worker = new Worker(resolve(import.meta.dirname, 'settings-file-worker.js'), {
            workerData: path,
        });
        worker.once('message', async (parsed: unknown) => {
            resolvePromise(parsed);
            await worker.terminate();
        });
        worker.once('error', reject);
        worker.once('exit', (exitCode) => {
            reject(
                new Error(`The settings file worker exited with code ${exitCode} before posting.`),
            );
        });
    });
}

/** Reads a settings file of any format, running a TS or JS one only when its text changed. */
export async function readSettingsFile(path: string) {
    return 'importModule' in configFileParsers[assertWrap.isDefined(deduceFileType(path))]
        ? await parseExecutableSettingsFile({
              path,
              contentHash: hashText(await readFile(path, 'utf8')),
          })
        : await parseConfigContents({
              configPath: path,
          });
}
