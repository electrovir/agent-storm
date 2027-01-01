import {assertWrap} from '@augment-vir/assert';
import {configFileParsers, deduceFileType, parseConfigContents} from 'config-vir';
import {fork} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {settingsFileProcessScriptPath} from './file-paths.js';

export function hashText(text: string) {
    return createHash('sha256').update(text).digest('hex');
}

/**
 * Each TS or JS settings file is run once per text, so a change to a file it imports isn't seen
 * until its own text changes. A failed run isn't kept, so the next read retries it, such as once a
 * new worktree's dependencies are installed.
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
    const parsed = runSettingsFileInProcess(path).catch((error: unknown) => {
        if (executableSettingsCache.get(path)?.parsed === parsed) {
            executableSettingsCache.delete(path);
        }
        throw error;
    });
    executableSettingsCache.set(path, {
        contentHash,
        parsed,
    });
    return parsed;
}

/** What a settings file's process sends back: the file's export, or why it failed. */
export type SettingsFileProcessMessage =
    | {
          parsed: unknown;
      }
    | {
          errorMessage: string;
      };

/**
 * Runs a TS or JS settings file in a child process rather than the server's own. `tsx watch`
 * restarts the dev server whenever a file the server imported changes, and a settings file imports
 * files from its repo, so running one in the server restarted it on every edit in a watched repo.
 *
 * Don't use a worker thread here: tsx starts an esbuild process in each thread that compiles
 * TypeScript, and Node never reaps a child process whose thread has ended, so each run would leave
 * a defunct one until the server exits.
 */
export function runSettingsFileInProcess(path: string) {
    return new Promise<unknown>((resolvePromise, reject) => {
        const child = fork(settingsFileProcessScriptPath, {
            /** Keeps what JSON drops or changes, such as dates. */
            serialization: 'advanced',
        });
        child.once('message', (message: SettingsFileProcessMessage) => {
            if ('parsed' in message) {
                resolvePromise(message.parsed);
            } else {
                reject(new Error(message.errorMessage));
            }
        });
        /** Not `once`: a failed start emits a second error, from `send`, that would go unhandled. */
        child.on('error', reject);
        /** Unlike `exit`, `close` comes after every message. */
        child.once('close', (exitCode, signal) => {
            reject(
                new Error(
                    `The settings file process stopped (${signal || exitCode}) before sending its export.`,
                ),
            );
        });
        child.send(path);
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
