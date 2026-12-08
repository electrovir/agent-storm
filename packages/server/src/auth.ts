import {ensureErrorAndPrependMessage, log} from '@augment-vir/common';
import {pendingAuthSecretPath} from 'agent-storm-util';
import {doesPasswordMatchHash, hashPassword} from 'auth-vir';
import {randomBytes} from 'node:crypto';
import {watch, writeSync, type FSWatcher} from 'node:fs';
import {mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {authSecretFileName, authSecretPath, serverStateDir} from './file-paths.js';
import {launcherOriginEnvVar} from './release-build.js';
import {getUserStore} from './users-database.js';

/**
 * Argon2 encoded hashes always start with `$argon2`. Any other content (e.g. a plain-text key left
 * over from an older version of this server) is treated as missing and replaced.
 */
const argon2Prefix = '$argon2';

const authState: {
    cachedHash: string | undefined;
    watcher: FSWatcher | undefined;
    regenerating: Promise<void> | undefined;
    /** Set while this process writes the secret file, so its own write doesn't trigger a reload. */
    isWritingSelf: boolean;
} = {
    cachedHash: undefined,
    watcher: undefined,
    regenerating: undefined,
    isWritingSelf: false,
};

async function readStoredHash(): Promise<string | undefined> {
    const contents = await readFile(authSecretPath, 'utf-8').catch(() => undefined);
    if (contents == undefined) {
        return undefined;
    }
    const trimmed = contents.trim();
    if (!trimmed.startsWith(argon2Prefix)) {
        return undefined;
    }
    return trimmed;
}

async function generateAndStoreSecret(): Promise<string> {
    const cleartext = randomBytes(32).toString('hex');
    const hash = await hashPassword(cleartext);
    await mkdir(serverStateDir, {
        recursive: true,
    });
    authState.isWritingSelf = true;
    try {
        await writeFile(authSecretPath, hash, {
            mode: 0o600,
        });
    } finally {
        authState.isWritingSelf = false;
    }
    authState.cachedHash = hash;
    return cleartext;
}

async function reportNewSecret(cleartext: string): Promise<void> {
    if (process.env[launcherOriginEnvVar]) {
        await writeFile(pendingAuthSecretPath, `${cleartext}\n`, {
            mode: 0o600,
        });
        log.info('A setup code is waiting. Run `npx agent-storm` to print it.');
        return;
    }
    const message = [
        `setup code: ${cleartext}`,
        'Enter it in the app to create the first admin account.',
        `Delete ${authSecretPath} to generate a new code.`,
        '',
    ].join('\n');
    try {
        /** Written to the terminal directly, past `index.ts`'s copy of stdout into the server log. */
        writeSync(process.stdout.fd, message);
    } catch {
        /**
         * A synchronous write throws (such as `EAGAIN` on a full non-blocking pipe); `log` does
         * not.
         */
        log.info(message);
    }
}

/** Uses the stored hash when there is a valid one, else generates and stores a new secret. */
async function loadOrGenerateSecret(): Promise<void> {
    const existing = await readStoredHash();
    if (existing) {
        authState.cachedHash = existing;
    } else {
        await reportNewSecret(await generateAndStoreSecret());
    }
}

function handleWatchEvent(filename: string | null): void {
    if (filename !== authSecretFileName || authState.isWritingSelf || authState.regenerating) {
        return;
    }
    authState.regenerating = loadOrGenerateSecret()
        .catch((error: unknown) => {
            log.error(
                ensureErrorAndPrependMessage(error, 'Failed to regenerate the setup code.').message,
            );
        })
        .finally(() => {
            authState.regenerating = undefined;
        });
}

/**
 * Prepares the setup code, which creates the first account. Once any account exists there is no
 * setup code, so this only cleans up a leftover one.
 */
export async function initAuth(): Promise<void> {
    if (await (await getUserStore()).hasActiveUsers()) {
        await removeSetupCode();
        return;
    }
    await mkdir(serverStateDir, {
        recursive: true,
    });
    await loadOrGenerateSecret();
    authState.watcher?.close();
    authState.watcher = watch(serverStateDir, (_eventType, filename) => {
        handleWatchEvent(filename);
    });
}

/** Deletes the setup code, once the first account exists. */
export async function removeSetupCode() {
    authState.watcher?.close();
    authState.watcher = undefined;
    authState.cachedHash = undefined;
    await Promise.all([
        rm(authSecretPath, {
            force: true,
        }),
        rm(pendingAuthSecretPath, {
            force: true,
        }),
    ]);
}

/** Whether `provided` is the setup code. Always false once an account exists. */
export async function verifySetupCode(provided: string | undefined): Promise<boolean> {
    const hash = authState.cachedHash;
    if (!provided || !hash) {
        return false;
    }
    return await doesPasswordMatchHash({
        password: provided,
        hash,
    });
}
