import {replaceExtension} from '@augment-vir/common';
import {currentOperatingSystem, OperatingSystem} from '@augment-vir/node';
import {builtInPluginBuildDirName, ReleaseDir} from 'agent-storm';
import {instanceName, instanceSuffix, sqliteWorkerFileName, userDataDir} from 'agent-storm-util';
import {homedir, tmpdir} from 'node:os';
import {basename, resolve} from 'node:path';
import {releaseBuild} from './release-build.js';

export const monorepoRoot = resolve(import.meta.dirname, '..', '..', '..');

/** Git-ignored directory at the repo root for runtime secrets and on-disk caches. */
export const notCommittedDir = resolve(monorepoRoot, '.not-committed');

/** Run with Node directly rather than through `npx`: Windows can't spawn `npx` without a shell. */
export const runstormCliPath = resolve(
    monorepoRoot,
    'node_modules',
    'runstorm',
    'dist',
    'cli',
    'cli.script.js',
);

export const nodePtyPrebuildsDir = resolve(monorepoRoot, 'node_modules', 'node-pty', 'prebuilds');

/** The top folder of a release, which holds its `server/` and `frontend/` folders. */
export const releaseRootDir = resolve(import.meta.dirname, '..');

/** The launcher bundled beside a release's server. Only a release has it. */
export const releaseLauncherPath = resolve(import.meta.dirname, 'launcher.js');

/**
 * This instance's files inside {@link notCommittedDir}. Two instances run from one checkout must not
 * share pane sessions or caches, so a named instance gets a subdirectory.
 */
const checkoutStateDir = instanceName
    ? resolve(notCommittedDir, 'instances', instanceName)
    : notCommittedDir;

/**
 * The server's own files: its accounts, setup code, and on-disk caches. Kept in {@link userDataDir}
 * so they outlive switching to another release, and so running from source and from a release share
 * one set of accounts on the same origin.
 */
export const serverStateDir = resolve(userDataDir, 'server-state');

/**
 * Argon2id hash of the setup code, which creates the first account. Only the hash is stored on
 * disk; the cleartext is shown once at startup. Deleted once an account exists.
 */
export const authSecretPath = resolve(serverStateDir, 'auth-secret');

/** The SQLite database of user accounts. */
export const usersDatabasePath = resolve(serverStateDir, 'users.db');

/** The keys that sign and encrypt login cookies. Replacing them logs every user out. */
export const jwtKeysPath = resolve(serverStateDir, 'jwt-keys.json');

/** When the user last touched the app, so time away counts across server restarts. */
export const lastUserInputPath = resolve(serverStateDir, 'last-user-input.json');

/**
 * Filename portion of {@link authSecretPath}, used to filter `fs.watch` events on
 * {@link serverStateDir} (the watcher delivers basenames, not full paths).
 */
export const authSecretFileName = basename(authSecretPath);

/** The server's VAPID key pair, which signs every Web Push it sends. Made on the first push. */
export const vapidKeysPath = resolve(serverStateDir, 'vapid-keys.json');

/**
 * Persisted folder-info cache so the sidebar reappears with last-known git/PR/pane state on server
 * restart instead of waiting a full sweep cycle to repopulate.
 */
export const folderInfoCachePath = resolve(serverStateDir, 'folder-info-cache.json');

/**
 * Persisted GitHub PR cache + auto-disable state. Survives server restarts so `tsx --watch` reloads
 * during dev don't blow away the 10-minute PR cache and trigger a fresh round of GraphQL fetches on
 * every file save, and so a rate-limit/auth auto-disable sticks until its expiry rather than
 * resetting on every restart.
 */
export const githubCachePath = resolve(serverStateDir, 'github-cache.json');

/**
 * Per-folder session tab lists (order + user-assigned names) for each pane kind. Lives here rather
 * than in {@link settingsJsonPath} because it's app state, not a hand-editable setting — but it
 * still has to survive daemon and server restarts, since a tab name the user typed can't be
 * regenerated the way git or PR state can.
 */
export const sessionStorePath = resolve(userDataDir, 'folder-state', 'pane-sessions.json');
/** The panes that were running when last checked, to restore after a reboot. */
export const livePanesPath = resolve(userDataDir, 'folder-state', 'live-panes.json');
/** Where {@link sessionStorePath} was kept before it moved, read only to migrate it. */
export const legacySessionStorePath = resolve(checkoutStateDir, 'pane-sessions.json');

/**
 * Each account's activity: per folder, the last keystroke sent to one of its panes, and per repo,
 * the last time it or one of its worktrees was opened. Backs the sidebar's "Sort by activity" and
 * "Hide Inactive" options. Persisted because the ordering it produces is only useful if it spans
 * the days the user has been working, not the current server process.
 */
export const userActivityPath = resolve(userDataDir, 'folder-state', 'user-activity.json');
/**
 * Where folder keystroke times were kept before activity was tracked per account, read only to
 * migrate it into {@link userActivityPath}.
 */
export const folderActivityPath = resolve(userDataDir, 'folder-state', 'folder-activity.json');
/** Where {@link folderActivityPath} was kept before it moved, read only to migrate it. */
export const legacyFolderActivityPath = resolve(checkoutStateDir, 'folder-activity.json');

/**
 * Where the server's throwaway files go, including the pty daemon's socket. Not `os.tmpdir()` on
 * macOS or Linux: it follows `TMPDIR`, so a server started from a shell without it (`/tmp`) and one
 * started from a shell with it (`/var/folders/...`) each find a different daemon. On Linux it's
 * also the shared `/tmp`, where another account could read these files or claim their fixed names
 * first.
 */
export const userTempDir = (
    {
        [OperatingSystem.Mac]: resolve(userDataDir, 'tmp'),
        [OperatingSystem.Linux]: resolve(userDataDir, 'tmp'),
        [OperatingSystem.Windows]: tmpdir(),
    } satisfies Record<OperatingSystem, string>
)[currentOperatingSystem];

const unixDaemonSocket = {
    path: resolve(userTempDir, `agent-storm${instanceSuffix}-pty.sock`),
    isFile: true,
};

/**
 * Where the pty daemon listens for new pane attachments. A Unix socket is a file that outlives a
 * crashed daemon; a Windows named pipe disappears with the process that owns it.
 */
export const daemonSocket = (
    {
        [OperatingSystem.Mac]: unixDaemonSocket,
        [OperatingSystem.Linux]: unixDaemonSocket,
        [OperatingSystem.Windows]: {
            path: String.raw`\\.\pipe\agent-storm${instanceSuffix}-pty`,
            isFile: false,
        },
    } satisfies Record<OperatingSystem, {path: string; isFile: boolean}>
)[currentOperatingSystem];

/**
 * Where a daemon started before {@link userTempDir} moved on macOS listens. Equal to
 * {@link daemonSocket}'s path everywhere else, where the socket never moved.
 */
export const legacyDaemonSocketPath = (
    {
        [OperatingSystem.Mac]: resolve(tmpdir(), `agent-storm${instanceSuffix}-pty.sock`),
        [OperatingSystem.Linux]: daemonSocket.path,
        [OperatingSystem.Windows]: daemonSocket.path,
    } satisfies Record<OperatingSystem, string>
)[currentOperatingSystem];

/** Where the pty daemon's stdout/stderr is redirected (it runs detached from the server). */
export const daemonLogPath = resolve(userTempDir, `agent-storm${instanceSuffix}-pty-daemon.log`);

/**
 * Mirror of the backend's stdout/stderr written from `index.ts`. Lets the assistant tail a file
 * instead of asking the user to copy/paste console output, especially when debugging WS / proxy
 * flows where the relevant log lines are dense and time-ordered.
 */
export const serverLogPath = resolve(userTempDir, `agent-storm${instanceSuffix}-server.log`);

/**
 * Browser-side errors, shipped to the backend by the frontend's error reporter. The app is used as
 * an installed PWA, which has no reachable devtools console, so this file is the only place a
 * frontend stack can be read after the fact.
 */
export const clientErrorLogPath = resolve(
    userTempDir,
    `agent-storm${instanceSuffix}-client-errors.log`,
);

/**
 * Debug entries shipped by the frontend, one JSON object per line, in one file per UTC hour. Files
 * older than a day are deleted, so search them all with `cat <dir>/*.jsonl | jq ...` and never
 * clean up by hand.
 */
export const debugLogDir = resolve(userTempDir, `agent-storm${instanceSuffix}-debug-logs`);

/**
 * One JSON object per line from both sides: the browser's slow windows (`side: 'client'`) and the
 * server's slow windows and startups (`side: 'server'`). The PWA has no devtools to profile in, so
 * this file is where a slowdown gets diagnosed.
 */
export const perfLogPath = resolve(userTempDir, `agent-storm${instanceSuffix}-perf.log`);

/**
 * A script the server spawns, from its source path. A release bundles each one into a `.js` file of
 * the same name beside the server's own bundle.
 */
function toSpawnedScriptPath(sourcePath: string) {
    return releaseBuild
        ? resolve(
              import.meta.dirname,
              replaceExtension({
                  path: basename(sourcePath),
                  newExtension: '.js',
              }),
          )
        : sourcePath;
}

/** The migrations that build {@link usersDatabasePath}. A release copies them beside its bundle. */
export const usersMigrationsDir = releaseBuild
    ? resolve(import.meta.dirname, 'migrations')
    : resolve(monorepoRoot, 'packages', 'common', 'prisma', 'migrations');

/**
 * The bundled worker thread that runs the users database's queries. Running from source, `npm
 * start` bundles it here.
 */
export const sqliteWorkerPath = resolve(
    releaseBuild ? import.meta.dirname : checkoutStateDir,
    sqliteWorkerFileName,
);

/** Daemon entrypoint that `ensureDaemon` spawns when no daemon is alive on {@link daemonSocket}. */
export const daemonScriptPath = toSpawnedScriptPath(
    resolve(import.meta.dirname, 'daemon', 'pty-daemon.ts'),
);

/** The child process that `runSettingsFileInProcess` runs each TS or JS settings file in. */
export const settingsFileProcessScriptPath = toSpawnedScriptPath(
    resolve(import.meta.dirname, 'settings-file-process.ts'),
);

/**
 * Where review folders were kept before they moved into the manual-review skill's folder,
 * `manualReviewSkillDir`.
 */
export const legacyReviewsDir = resolve(userDataDir, 'reviews');

/**
 * The user's settings file, managed via the settings modal. It may also be YAML, TOML, or TS until
 * the modal first saves it.
 */
export const settingsJsonPath = resolve(userDataDir, 'settings.json');

export const pendingReposDir = resolve(serverStateDir, 'pending-repos');

/** The app's own state, such as the repo list, kept apart from the user's settings. */
export const appStatePath = resolve(userDataDir, 'state.json');

/** Each folder (or symlink to one) in here is an external plugin. */
export const pluginsDir = resolve(userDataDir, 'plugins');

/** Held both settings and app state before they were split. Migrated once on startup. */
export const legacyConfigPath = resolve(userDataDir, 'config.json');

/**
 * Text that failed to reach a pane, such as a review verdict, one JSON object per line, so it can
 * be sent again by hand. Kept in {@link userDataDir} since the server log is wiped on every
 * restart.
 */
export const failedPaneInputsPath = resolve(userDataDir, 'failed-pane-inputs.jsonl');

/**
 * The built frontend the server serves: a release's own, or, running from source, the one `npm
 * start` rebuilds on every change.
 */
export const frontendDir = releaseBuild
    ? resolve(import.meta.dirname, '..', ReleaseDir.Frontend)
    : resolve(checkoutStateDir, 'frontend');

export const frontendIndexPath = resolve(frontendDir, 'index.html');

/** The folder a built-in plugin's manifest and bundles are in. */
export function findBuiltInPluginDir(pluginId: string) {
    return releaseBuild
        ? resolve(import.meta.dirname, '..', ReleaseDir.Plugins, pluginId)
        : resolve(monorepoRoot, 'packages', `plugin-${pluginId}`, builtInPluginBuildDirName);
}

/** Each plugin's own folder of files it keeps, by plugin id. */
export const pluginDataDir = resolve(userDataDir, 'plugin-data');

/** Each plugin's own folder of throwaway files, by plugin id. */
export const pluginTempDir = resolve(userTempDir, `agent-storm${instanceSuffix}-plugins`);

/** Held the Review tab's settings before they moved into the settings file. */
export const legacyReviewConfigPath = resolve(userDataDir, 'review-config.json');

/** Each account's UI layout, in a directory named by its user id. */
export const uiLayoutsDir = resolve(userDataDir, 'ui-layouts');

/**
 * An account's main tab order file, and its directory of each folder's UI state, one directory per
 * folder that is deleted with the folder. Undefined for the layout kept from before accounts
 * existed, which the first admin adopts.
 */
export function getUiLayoutPaths(userId: string | undefined) {
    const dir = userId ? resolve(uiLayoutsDir, userId) : userDataDir;
    return {
        appLayoutPath: resolve(dir, 'ui-layout.json'),
        folderStatesDir: resolve(dir, 'folders'),
    };
}

/**
 * Where daily snapshots of the user's settings file are written. Lives alongside the config (not in
 * `.not-committed/`, which is per-checkout) so backups survive a server reinstall as long as the
 * user's home directory is intact.
 */
export const configBackupDir = resolve(userDataDir, 'config-backups');

/**
 * Installed location of the Vir Icons VS Code extension, the source of truth for the Diff pane's
 * file-type icons. Only read by `generate-file-icons.script.ts`, which copies the icons it needs
 * into {@link fileIconsDir} so the app itself never depends on VS Code being installed.
 */
export const virIconsExtensionDir = resolve(homedir(), '.vscode', 'extensions', 'vir-icons');

/**
 * VS Code's bundled language extensions. An icon theme keys most of its common entries by language
 * id rather than by file extension, and these are what map one to the other, so
 * `generate-file-icons.script.ts` reads them to flatten `languageIds` down to extensions.
 */
export const vsCodeBundledExtensionsDir = resolve(
    '/Applications/downloaded/Visual Studio Code.app/Contents/Resources/app/extensions',
);

/** Where {@link virIconsExtensionDir}'s icons are copied to, for the frontend to fetch lazily. */
export const fileIconsDir = resolve(
    monorepoRoot,
    'packages',
    'frontend',
    'www-static',
    'file-icons',
);

/** Generated extension/filename to icon map that pairs with {@link fileIconsDir}. */
export const fileIconMapPath = resolve(
    monorepoRoot,
    'packages',
    'plugin-diff',
    'src',
    'util',
    'file-icon-map.generated.ts',
);
