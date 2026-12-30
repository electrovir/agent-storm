// cspell:words subshell, backgrounded, ptmx, ptys, rrggbb, spawnp

import {PaneKind, PaneStatus} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {getObjectTypedKeys, omitObjectKeys} from '@augment-vir/common';
import {currentOperatingSystem, OperatingSystem} from '@augment-vir/node';
import {defaultUserDataDir, InstanceEnvVar, userDataDir} from 'agent-storm-util';
import {type AnyDuration} from 'date-vir';
import {spawn, type IPty} from 'node-pty';
import {existsSync} from 'node:fs';
import {homedir} from 'node:os';
import {basename, delimiter, dirname, join, resolve, sep} from 'node:path';
import {createDaemonLog} from './daemon-log.js';
import {killProcessTree, snapshotProcessTable} from './kill-process-tree.js';
import {defaultSessionId, type StatusEntry, type TerminalColors} from './protocol.js';

const sizeLog = createDaemonLog('size');
const reapLog = createDaemonLog('reap');

/** How long a pane stays busy after its last output. */
const idleThreshold = {
    milliseconds: 2000,
} as const satisfies AnyDuration;

type PaneShell = {
    path: string;
    buildArgs: Record<PaneKind, () => string[]>;
    /**
     * Whether the pty's foreground process is something other than the shell, meaning a command is
     * running in it.
     */
    isRunningCommand: (pty: Readonly<IPty>) => boolean;
};

function createUnixPaneShell(): PaneShell {
    const path = process.env.SHELL || '/bin/bash';
    const shellName = basename(path);
    return {
        path,
        buildArgs: {
            [PaneKind.Shell]() {
                return [
                    '-l',
                ];
            },
        },
        /**
         * Node-pty's `process` names the pty's foreground process, which is the shell itself only
         * while it sits at its prompt.
         */
        isRunningCommand(pty) {
            return pty.process !== shellName;
        },
    };
}

function createWindowsPaneShell(): PaneShell {
    /** PowerShell 7 when it's installed; Windows PowerShell ships with every Windows. */
    const path = (process.env.PATH || '')
        .split(delimiter)
        .some((directory) => directory && existsSync(join(directory, 'pwsh.exe')))
        ? 'pwsh.exe'
        : 'powershell.exe';
    return {
        path,
        buildArgs: {
            [PaneKind.Shell]() {
                return [
                    '-NoLogo',
                ];
            },
        },
        /**
         * Node-pty on Windows has no foreground process to read: its `process` is always the
         * terminal name. Output alone decides whether a shell pane is busy.
         */
        isRunningCommand() {
            return false;
        },
    };
}

/** The shell every pane runs in. */
const paneShell = (
    {
        [OperatingSystem.Mac]: createUnixPaneShell,
        [OperatingSystem.Linux]: createUnixPaneShell,
        [OperatingSystem.Windows]: createWindowsPaneShell,
    } satisfies Record<OperatingSystem, () => PaneShell>
)[currentOperatingSystem]();

type PaneSize = {
    cols: number;
    rows: number;
};

type Subscriber = {
    onData: (data: string) => void;
    onExit: (exitCode: number | undefined) => void;
    /**
     * Most-recent viewport size reported by this client. Undefined until the client sends its first
     * resize. Used to compute the pane-wide min size below.
     */
    size: PaneSize | undefined;
};

type PaneEntry = {
    readonly key: string;
    /**
     * Identity duplicated out of the map key so kills and status listings can filter on fields
     * instead of parsing the key. Parsing was already fragile with two segments; with a third it
     * would be wrong, and a `startsWith` folder match would make killing `/repo/foo` also kill
     * `/repo/foobar`.
     */
    folder: string;
    kind: PaneKind;
    sessionId: string;
    pty: IPty | undefined;
    spawnGeneration: number;
    lastOutputAt: number;
    exitCode: number | undefined;
    subscribers: Set<Subscriber>;
    /** Last size handed to {@link IPty.resize}, so the size log only fires on an actual change. */
    appliedSize: PaneSize | undefined;
    /** Bounded scrollback used to replay output to a newly attaching client. */
    scrollbackChunks: string[];
    scrollbackBytes: number;
    /** See {@link replayedPrivateModes}. */
    privateModes: Map<number, boolean>;
    /** An unfinished mode sequence at the end of the last chunk, finished by the next one. */
    privateModeScanTail: string;
    /**
     * Palette this pane's OSC 10 / 11 queries are answered with. Undefined until a client attaches
     * carrying valid colors, which is also how "leave those queries unanswered" is expressed.
     */
    colors: TerminalColors | undefined;
};

/** Bounded replay buffer per pane for newly attached browser terminals. */
const maxScrollbackBytes = 10_000_000;

/**
 * Ceiling on scrollback held across every pane. The per-pane cap alone used to bound total usage at
 * a predictable `folders × 2 × 10 MB`, but a folder can now hold arbitrarily many sessions per
 * kind, so the product is user-driven and unbounded. When the total is exceeded, scrollback is
 * trimmed from the least-recently-active panes first — a background session the user hasn't looked
 * at in an hour is the cheapest thing to forget, and the client's own `scrollbackLimit` (20k lines
 * by default) means most of a 10 MB buffer would never be replayed anyway.
 */
const maxTotalScrollbackBytes = 200_000_000;

const scrollbackBudget = {
    totalBytes: 0,
};

function trimScrollback({
    entry,
    bytesToDrop,
    keepNewestChunk,
}: Readonly<{entry: PaneEntry; bytesToDrop: number; keepNewestChunk?: boolean | undefined}>) {
    const maxChunksToDrop = entry.scrollbackChunks.length - (keepNewestChunk ? 1 : 0);
    let droppedChunks = 0;
    let droppedBytes = 0;
    while (droppedChunks < maxChunksToDrop && droppedBytes < bytesToDrop) {
        droppedBytes += entry.scrollbackChunks[droppedChunks]?.length ?? 0;
        droppedChunks++;
    }
    if (droppedChunks === 1) {
        entry.scrollbackChunks.shift();
    } else if (droppedChunks) {
        entry.scrollbackChunks = entry.scrollbackChunks.slice(droppedChunks);
    }
    entry.scrollbackBytes -= droppedBytes;
    return droppedBytes;
}

/**
 * Drop whole chunks from the oldest-output panes until the global budget is satisfied. `protected`
 * is the pane that just received output — trimming it would throw away the very data the user is
 * most likely watching, so it is only touched if nothing else remains to give.
 */
function enforceTotalScrollbackBudget(protectedEntry: PaneEntry): void {
    if (scrollbackBudget.totalBytes <= maxTotalScrollbackBytes) {
        return;
    }
    const trimOrder = Array.from(panes.values())
        .filter((entry) => entry !== protectedEntry && entry.scrollbackBytes > 0)
        .sort((first, second) => first.lastOutputAt - second.lastOutputAt);
    for (const entry of trimOrder) {
        scrollbackBudget.totalBytes -= trimScrollback({
            entry,
            bytesToDrop: scrollbackBudget.totalBytes - maxTotalScrollbackBytes,
        });
        if (scrollbackBudget.totalBytes <= maxTotalScrollbackBytes) {
            return;
        }
    }
}

function appendScrollback(entry: PaneEntry, data: string): void {
    const previousBytes = entry.scrollbackBytes;
    entry.scrollbackChunks.push(data);
    entry.scrollbackBytes += data.length;
    if (entry.scrollbackBytes > maxScrollbackBytes) {
        trimScrollback({
            entry,
            bytesToDrop: entry.scrollbackBytes - maxScrollbackBytes,
            keepNewestChunk: true,
        });
    }
    if (panes.get(entry.key) === entry) {
        scrollbackBudget.totalBytes += entry.scrollbackBytes - previousBytes;
    }
    enforceTotalScrollbackBudget(entry);
}

/**
 * DEC private modes whose latest setting is replayed ahead of the scrollback. Full-screen programs
 * (claude, vim, less) may hide the cursor (`CSI ?25l`) only at startup, so once trimming drops that
 * chunk a reattaching xterm draws its own cursor over the TUI's caret. Alternate-screen and
 * synchronized-output modes are left out because they change how the replay itself is drawn.
 */
const replayedPrivateModes: ReadonlySet<number> = new Set([
    1,
    12,
    25,
    1000,
    1002,
    1003,
    1004,
    1005,
    1006,
    1015,
    2004,
]);

// eslint-disable-next-line no-control-regex
const privateModeRegExp = /\x1b\[\?([\d;]+)([hl])/g;
// eslint-disable-next-line no-control-regex, sonarjs/no-control-regex
const partialPrivateModeRegExp = /\x1b(?:\[(?:\?[\d;]*)?)?$/;

function trackPrivateModes(entry: PaneEntry, data: string): void {
    if (!entry.privateModeScanTail && !data.includes('\x1b')) {
        return;
    }
    const scanned = entry.privateModeScanTail + data;
    for (const [
        ,
        params,
        setOrReset,
    ] of scanned.matchAll(privateModeRegExp)) {
        params?.split(';').forEach((param) => {
            const mode = Number(param);
            if (replayedPrivateModes.has(mode)) {
                entry.privateModes.set(mode, setOrReset === 'h');
            }
        });
    }
    entry.privateModeScanTail = partialPrivateModeRegExp.exec(scanned)?.[0] || '';
}

function privateModesReplay(entry: PaneEntry): string {
    return Array.from(
        entry.privateModes,
        ([
            mode,
            isSet,
        ]) => `\x1b[?${mode}${isSet ? 'h' : 'l'}`,
    ).join('');
}

function clearScrollback(entry: PaneEntry): void {
    if (panes.get(entry.key) === entry) {
        scrollbackBudget.totalBytes -= entry.scrollbackBytes;
    }
    entry.scrollbackChunks = [];
    entry.scrollbackBytes = 0;
}

const panes = new Map<string, PaneEntry>();

/**
 * Every pty the daemon has spawned and not yet released.
 *
 * {@link panes} cannot serve this role. An entry that is deleted, or that has its `pty` cleared
 * without a release, leaves the pty referenced by nothing — and an fd nothing references can never
 * be closed, by cleanup code or by GC, which is how the daemon once reached macOS's 511-pty ceiling
 * while holding only 147 panes. Membership here is the invariant that makes a missed release
 * recoverable: a pty enters in {@link startPty} and leaves only in {@link releasePty}, after its fd
 * is closed, so {@link sweepOrphanedPtys} can always find one that fell out of the map.
 */
const livePtys = new Set<IPty>();

/**
 * Ceiling on ptys held at once, well under `kern.tty.ptmx_max` (511 by default) — a limit shared
 * with every other process on the machine, not a per-process budget. Crossing it fails the one pane
 * being spawned, with a message in that pane, instead of letting the daemon take every
 * `posix_spawnp` on the machine down with it.
 */
const maxLivePtys = 400;

/** Diagnostic counterpart to {@link livePtys}, for the reap log and its tests. */
export function livePtyCount(): number {
    return livePtys.size;
}

function normalizePath(path: string): string {
    const expanded =
        path === '~'
            ? homedir()
            : path.startsWith('~/') || path.startsWith(`~${sep}`)
              ? join(homedir(), path.slice(2))
              : path;
    return resolve(expanded);
}

function resolveSessionId(sessionId: string | undefined): string {
    return sessionId || defaultSessionId;
}

function paneKey(folder: string, kind: PaneKind, sessionId: string | undefined): string {
    return `${folder}:${kind}:${resolveSessionId(sessionId)}`;
}

function ensureEntry(folder: string, kind: PaneKind, sessionId: string | undefined): PaneEntry {
    const key = paneKey(folder, kind, sessionId);
    const existing = panes.get(key);
    if (existing) {
        return existing;
    }
    const entry: PaneEntry = {
        key,
        folder,
        kind,
        sessionId: resolveSessionId(sessionId),
        pty: undefined,
        spawnGeneration: 0,
        lastOutputAt: 0,
        exitCode: undefined,
        subscribers: new Set(),
        appliedSize: undefined,
        scrollbackChunks: [],
        scrollbackBytes: 0,
        privateModes: new Map(),
        privateModeScanTail: '',
        colors: undefined,
    };
    panes.set(key, entry);
    return entry;
}

function removePane(entry: Readonly<PaneEntry>) {
    if (panes.get(entry.key) === entry) {
        panes.delete(entry.key);
        scrollbackBudget.totalBytes -= entry.scrollbackBytes;
    }
}

/**
 * Build the env we hand to a freshly spawned shell. Strips:
 *
 * - From `PATH`, only the npm-injected `node_modules/.bin` entries (because `npm start` was the
 *   daemon's grandparent and npm prepends every ancestor `node_modules/.bin` to PATH). The rest of
 *   PATH is preserved verbatim. Previously we dropped PATH entirely and relied on `/etc/zprofile`'s
 *   `path_helper` to rebuild it during shell startup, but that rebuild only produces the
 *   `/etc/paths` + `/etc/paths.d/*` defaults — it loses every PATH entry the user inherited from
 *   launchd / their terminal app (e.g. `~/.claude/local`, Homebrew on Apple silicon,
 *   manually-managed bin dirs). Aliases like `claude=~/.claude/local/claude` still worked because
 *   the alias supplies a full path, but `command claude` (which bypasses aliases and goes through
 *   `PATH` lookup) couldn't find the binary, so "Restart AI session" silently no-op'd even though
 *   the user's raw terminal could run the exact same string.
 * - `BACKEND_PORT` / `AGENT_STORM_FRONTEND_DIR` because those are internal agent-storm orchestration
 *   env vars set in `packages/scripts/src/start.script.ts`. They have no business leaking into the
 *   user's shell — a `claude` session that inspects `env` would otherwise see them and could be
 *   tricked into talking to the backend, and any subshell the user starts would inherit them too.
 *   The same goes for `AGENT_STORM_INSTANCE`: a debug instance started from a tab must not inherit
 *   it.
 * - Every `npm_*` var (`npm_config_*`, `npm_lifecycle_*`, `npm_package_*`, `npm_execpath`, …). npm
 *   exports its entire resolved config to child processes, so because the daemon was launched via
 *   `npm exec` / `npx`, those vars are frozen into the daemon's environment — including
 *   `npm_config_prefix`, which pins the global-install location to whichever node version was
 *   active at daemon start. Inheriting them makes `npm i -g` inside a spawned shell write to that
 *   frozen prefix regardless of the shell's current `nvm`-selected node, so `npm -v` never reflects
 *   the install. A real terminal started from the OS has none of these, so neither should ours.
 */
function spawnEnv(): NodeJS.ProcessEnv {
    const npmInjectedKeys = getObjectTypedKeys(process.env).filter((key) => {
        return String(key).toLowerCase().startsWith('npm_');
    });
    const base = omitObjectKeys(process.env, [
        'BACKEND_PORT',
        'AGENT_STORM_FRONTEND_DIR',
        InstanceEnvVar.Name,
        InstanceEnvVar.DataDir,
        /**
         * A daemon started from Terminal.app inherits that tab's identity. With these set, macOS's
         * `/etc/zshrc_Apple_Terminal` treats every pane as that one tab: all panes share its
         * session-restore and history files under `~/.zsh_sessions`.
         */
        'TERM_SESSION_ID',
        'TERM_PROGRAM',
        'TERM_PROGRAM_VERSION',
        ...npmInjectedKeys,
    ]);
    /**
     * Drop entries the npm CLI prepends when running a script (every ancestor `<repo>/node_modules/
     * .bin`). Keep everything else so user-customized PATH additions inherited from launchd /
     * Terminal.app survive into the spawned shell.
     */
    const cleanedPath = process.env.PATH?.split(delimiter)
        .filter((entry) => {
            return !(basename(entry) === '.bin' && basename(dirname(entry)) === 'node_modules');
        })
        .join(delimiter);
    /** Windows spells it `Path`, and a second `PATH` key beside it would leave both in the env. */
    const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH') || 'PATH';
    return {
        ...base,
        ...(cleanedPath
            ? {
                  [pathKey]: cleanedPath,
              }
            : {}),
        /**
         * Tells the manual-review skill and the `claude` shell wrapper which instance's files to
         * use. Left unset for the default folder, which they all fall back to: a test that points
         * `HOME` at a temp folder would otherwise still write to the real one.
         */
        ...(userDataDir === defaultUserDataDir
            ? {}
            : {
                  [InstanceEnvVar.DataDir]: userDataDir,
              }),
    };
}

/**
 * Compute the smallest viewport across all currently-attached subscribers and resize the PTY to
 * match. Subscribers that haven't reported a size yet are skipped. When no subscriber has a size,
 * the pty keeps whatever dimensions it had (either the spawn default or the last applied min); this
 * matters mostly during the brief window between a new socket attaching and its first resize
 * message arriving.
 */
function applyMinSize(entry: PaneEntry): void {
    if (!entry.pty) {
        return;
    }
    const sizes = Array.from(entry.subscribers, (subscriber) => subscriber.size).filter(
        (size): size is PaneSize => size != undefined,
    );
    if (sizes.length === 0) {
        return;
    }
    const cols = sizes.reduce((min, size) => Math.min(min, size.cols), Number.POSITIVE_INFINITY);
    const rows = sizes.reduce((min, size) => Math.min(min, size.rows), Number.POSITIVE_INFINITY);
    if (!Number.isFinite(cols) || !Number.isFinite(rows)) {
        return;
    }
    if (cols !== entry.appliedSize?.cols || rows !== entry.appliedSize.rows) {
        /**
         * Temporary diagnostic for panes whose text wraps at the wrong column. Every reported size
         * is listed, not just the winning min, because the suspected cause is a subscriber the user
         * can no longer see (a backgrounded phone, a suspended PWA window) holding the pty below
         * the size the visible terminal is drawing at.
         */
        const reported = Array.from(entry.subscribers, (subscriber) => {
            return subscriber.size
                ? `${subscriber.size.cols}x${subscriber.size.rows}`
                : 'unreported';
        }).join(', ');
        sizeLog(
            [
                paneKey(entry.folder, entry.kind, entry.sessionId),
                `-> ${cols}x${rows}`,
                `from [${reported}]`,
            ].join(' '),
        );
    }
    entry.appliedSize = {
        cols,
        rows,
    };
    entry.pty.resize(cols, rows);
}

/**
 * Close the pty's master file descriptor.
 *
 * Killing the child process is not enough: node-pty holds a read stream over the master fd, and
 * macOS keeps a pty allocated for as long as any process holds its master. Without this, every dead
 * pane leaves one pty allocated for the daemon's whole lifetime, and `kern.tty.ptmx_max` (511 by
 * default) is reached after a few hundred restarts — at which point every spawn anywhere on the
 * machine fails with `posix_spawnp failed`.
 *
 * `destroy` also SIGHUPs the pty's pid once the stream closes, which node-pty swallows when the
 * process is already gone. Call it right after the kill rather than later: the longer the gap, the
 * larger the (tiny) window in which the OS could have recycled that pid onto an unrelated process.
 */
function releasePty(pty: IPty): void {
    /** `destroy` is implemented by node-pty's unix terminal but missing from its public `IPty`. */
    const destroyable: IPty & {destroy?: (() => void) | undefined} = pty;
    try {
        destroyable.destroy?.();
    } catch {
        /* the fd may already be closed — nothing left to release */
    }
    livePtys.delete(pty);
}

function killUnixPaneTree({
    pty,
    immediate,
    processTable,
}: Readonly<{
    pty: Readonly<IPty>;
    immediate: boolean | undefined;
    processTable: string | undefined;
}>) {
    return killProcessTree(pty.pid, {
        expectedParentPid: process.pid,
        immediate,
        processTable,
    });
}

/** Kills a pane's whole process tree. Returns false when the pane's pid is no longer ours. */
const paneTreeKillers: Record<OperatingSystem, typeof killUnixPaneTree> = {
    [OperatingSystem.Mac]: killUnixPaneTree,
    [OperatingSystem.Linux]: killUnixPaneTree,
    /**
     * Left to {@link releasePty}: node-pty's Windows `kill` ends every process attached to the
     * pane's console, which is the whole tree.
     */
    [OperatingSystem.Windows]() {
        return true;
    },
};

/**
 * Kill a pane's process tree, release its fd, and clear the entry's pty. Every teardown path goes
 * through here so none of them can forget the parent check that keeps a recycled pid from taking an
 * unrelated process tree down with it.
 */
function teardownPaneProcess(
    entry: PaneEntry,
    {
        immediate,
        processTable,
    }: Readonly<{
        immediate?: boolean | undefined;
        processTable?: string | undefined;
    }> = {},
): void {
    const pty = entry.pty;
    if (!pty) {
        return;
    }
    const killed = paneTreeKillers[currentOperatingSystem]({
        pty,
        immediate,
        processTable,
    });
    if (!killed) {
        reapLog(
            `${paneKey(entry.folder, entry.kind, entry.sessionId)} not killed (pid ${pty.pid} is no longer ours)`,
        );
    }
    releasePty(pty);
    entry.pty = undefined;
}

/** Six hex digits, no leading `#` — the only form {@link TerminalColors} travels in. */
const hexColorRegExp = /^[\da-f]{6}$/i;

/**
 * Colors arrive as untrusted search params, so anything that isn't plain six-digit hex is dropped
 * rather than guessed at: a malformed value reaching {@link toOscColor} would produce a reply the
 * asking app can't parse, which is worse than no reply at all.
 */
function parseTerminalColors(
    colors: Readonly<TerminalColors> | undefined,
): TerminalColors | undefined {
    if (
        !colors ||
        !hexColorRegExp.test(colors.foreground) ||
        !hexColorRegExp.test(colors.background)
    ) {
        return undefined;
    }
    return {
        foreground: colors.foreground.toLowerCase(),
        background: colors.background.toLowerCase(),
    };
}

/**
 * Terminals answer color queries with 16 bits per channel (`rgb:RRRR/GGGG/BBBB`), so each 8-bit
 * pair is doubled rather than zero-padded — `ff` means full intensity and has to stay full at 16
 * bits, where `ff00` would read as roughly 99.6% and `00ff` as nearly black.
 */
function toOscColor(hex: string) {
    const channels = [
        hex.slice(0, 2),
        hex.slice(2, 4),
        hex.slice(4, 6),
    ].map((channel) => {
        return `${channel}${channel}`;
    });
    return `rgb:${channels.join('/')}`;
}

/**
 * Answer a pty's OSC 10 (foreground) and OSC 11 (background) color queries here in the daemon
 * instead of in the browser. Codex draws the gray block behind its prompt only when both answers
 * come back within roughly 100 ms of asking, and a browser round trip can't promise that: the reply
 * would have to cross pty → daemon → websocket → xterm → websocket → pty, and a pane in a folder
 * the user hasn't opened holds its output behind the fit gate until activation, so the query would
 * be answered minutes late or reach xterm only as replayed scrollback. From here it's a
 * sub-millisecond write that works with no client attached at all.
 *
 * Only `?` queries are answered. The set form (`ESC ]11;#rrggbb ST`) expects no reply, and echoing
 * one back at the app would be gibberish on its stdin.
 */
function answerColorQueries(entry: PaneEntry, data: string) {
    const colors = entry.colors;
    const pty = entry.pty;
    if (!colors || !pty) {
        return;
    }
    /** `ESC ]` opens the OSC string and `ESC \` (ST) terminates it. */
    const foregroundReply = data.includes(']10;?')
        ? `\u001B]10;${toOscColor(colors.foreground)}\u001B\\`
        : '';
    const backgroundReply = data.includes(']11;?')
        ? `\u001B]11;${toOscColor(colors.background)}\u001B\\`
        : '';
    if (foregroundReply || backgroundReply) {
        pty.write(foregroundReply + backgroundReply);
    }
}

function startPty({
    folder,
    kind,
    entry,
}: Readonly<{
    folder: string;
    kind: PaneKind;
    entry: PaneEntry;
}>): void {
    entry.spawnGeneration += 1;
    const spawnGeneration = entry.spawnGeneration;
    const cwd = normalizePath(folder);
    /** A new process starts from the terminal's defaults, not from what the last one set. */
    entry.privateModes = new Map();
    entry.privateModeScanTail = '';
    try {
        if (livePtys.size >= maxLivePtys) {
            /**
             * Thrown rather than returned so the catch below reports it in the pane like any other
             * spawn failure.
             */
            throw new Error(`daemon already holds ${livePtys.size} ptys (limit ${maxLivePtys})`);
        }
        const pty = spawn(paneShell.path, paneShell.buildArgs[kind](), {
            name: 'xterm-256color',
            cols: 120,
            rows: 32,
            cwd,
            env: spawnEnv(),
        });
        livePtys.add(pty);
        entry.pty = pty;
        entry.exitCode = undefined;
        entry.lastOutputAt = Date.now();
        pty.onData((data) => {
            entry.lastOutputAt = Date.now();
            answerColorQueries(entry, data);
            trackPrivateModes(entry, data);
            appendScrollback(entry, data);
            entry.subscribers.forEach((subscriber) => {
                subscriber.onData(data);
            });
        });
        pty.onExit(({exitCode}) => {
            /**
             * Release before the generation check: a superseded pty still owns an fd, and the
             * restart that replaced it released only the pty it could still see.
             */
            releasePty(pty);
            if (entry.spawnGeneration !== spawnGeneration) {
                return;
            }
            entry.exitCode = exitCode;
            entry.pty = undefined;
            const message = `[pty ${kind} for ${folder} exited with code ${exitCode}]\r\n`;
            appendScrollback(entry, message);
            entry.subscribers.forEach((subscriber) => {
                subscriber.onData(message);
                subscriber.onExit(exitCode);
            });
        });
        /**
         * If a restart happens while clients are still attached (each carrying their last reported
         * size), pull the fresh pty down to the existing min before any data flows.
         */
        applyMinSize(entry);
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const message = `[pty ${kind} failed to spawn: ${reason}]\r\n`;
        entry.exitCode = -1;
        appendScrollback(entry, message);
        entry.subscribers.forEach((subscriber) => {
            subscriber.onData(message);
            subscriber.onExit(-1);
        });
    }
}

function limitScrollbackLines(chunks: ReadonlyArray<string>, scrollbackLimit: number | undefined) {
    if (!scrollbackLimit || scrollbackLimit < 1) {
        return chunks.join('');
    }
    let remainingLines = Math.floor(scrollbackLimit);
    for (let chunkIndex = chunks.length - 1; chunkIndex >= 0; chunkIndex--) {
        const chunk = chunks[chunkIndex] || '';
        let newlineIndex = chunk.length;
        while (newlineIndex > 0) {
            newlineIndex = chunk.lastIndexOf('\n', newlineIndex - 1);
            if (newlineIndex < 0) {
                break;
            }
            remainingLines--;
            if (!remainingLines) {
                return `${chunk.slice(newlineIndex + 1)}${chunks.slice(chunkIndex + 1).join('')}`;
            }
        }
    }
    return chunks.join('');
}

export function attachPane({
    folder,
    kind,
    sessionId,
    colors,
    scrollbackLimit,
    onData,
    onExit,
}: Readonly<{
    folder: string;
    kind: PaneKind;
    /** Which session tab to attach to. Empty/omitted resolves to the folder+kind's default. */
    sessionId?: string | undefined;
    /**
     * Palette to answer this pane's OSC 10 / 11 queries with. Omitted or malformed colors leave the
     * stored pair alone: a second client attaching without colors shouldn't make a pane that was
     * answering those queries stop.
     */
    colors?: Readonly<TerminalColors> | undefined;
    /**
     * Client-requested cap on replayed scrollback lines. Truncates the returned `scrollback` to the
     * last N lines so a client with a small terminal buffer doesn't receive history it will
     * discard. Omitted replays the full buffered scrollback.
     */
    scrollbackLimit?: number | undefined;
    onData: (data: string) => void;
    onExit: (exitCode: number | undefined) => void;
}>): {
    isNew: boolean;
    isRunning: boolean;
    scrollback: string;
    setSize: (cols: number, rows: number) => void;
    setColors: (colors: Readonly<TerminalColors>) => void;
    detach: () => void;
} {
    const entry = ensureEntry(folder, kind, sessionId);
    /**
     * Stored before the spawn below so the very first prompt's color queries — which codex fires
     * within milliseconds of starting — already have an answer waiting.
     */
    entry.colors = parseTerminalColors(colors) || entry.colors;
    const isNew = !entry.pty;
    if (!entry.pty) {
        startPty({
            folder,
            kind,
            entry,
        });
    }
    const subscriber: Subscriber = {
        onData,
        onExit,
        size: undefined,
    };
    entry.subscribers.add(subscriber);
    /**
     * The attaching xterm answers every Device Attributes query (`CSI c`, `CSI > c`, `CSI = c`) and
     * mode query (`CSI ? Ps $ p`, `CSI Ps $ p`) it parses, including stale ones in the replay.
     * Those answers reach the pty as typed input, and an idle shell prints them at the prompt as
     * `1;2c` or `2026;2$y`.
     */
    const scrollback =
        privateModesReplay(entry) +
        limitScrollbackLines(entry.scrollbackChunks, scrollbackLimit).replaceAll(
            // eslint-disable-next-line no-control-regex
            /\x1b\[(?:[>=]?0?c|\??\d+\$p)/g,
            '',
        );
    return {
        isNew,
        /**
         * False when {@link startPty} just failed (the OS refusing another PTY is the common case),
         * which tells the backend the command it forwarded never actually ran.
         */
        isRunning: !!entry.pty,
        scrollback,
        setSize(cols, rows) {
            if (cols < 1 || rows < 1) {
                return;
            }
            subscriber.size = {
                cols,
                rows,
            };
            applyMinSize(entry);
        },
        setColors(updatedColors) {
            entry.colors = parseTerminalColors(updatedColors) || entry.colors;
        },
        detach() {
            entry.subscribers.delete(subscriber);
            /**
             * Detaching may have removed the smallest viewport — recompute so the pty grows back up
             * to whatever the remaining clients allow.
             */
            applyMinSize(entry);
        },
    };
}

export function writeToPane({
    folder,
    kind,
    sessionId,
    data,
}: Readonly<{
    folder: string;
    kind: PaneKind;
    sessionId?: string | undefined;
    data: string;
}>): void {
    const entry = panes.get(paneKey(folder, kind, sessionId));
    entry?.pty?.write(data);
}

export function restartPane({
    folder,
    kind,
    sessionId,
}: Readonly<{
    folder: string;
    kind: PaneKind;
    sessionId?: string | undefined;
}>): void {
    const entry = ensureEntry(folder, kind, sessionId);
    teardownPaneProcess(entry);
    entry.exitCode = undefined;
    clearScrollback(entry);
    startPty({
        folder,
        kind,
        entry,
    });
}

/**
 * Tear down one session, leaving its siblings alone. Used by the session-close flow; the store-side
 * removal happens in the backend, so a call for an already-dead session is a harmless no-op.
 */
export function killPaneSession({
    folder,
    kind,
    sessionId,
}: Readonly<{
    folder: string;
    kind: PaneKind;
    sessionId: string;
}>): void {
    const key = paneKey(folder, kind, sessionId);
    const entry = panes.get(key);
    if (entry) {
        teardownPaneProcess(entry);
        removePane(entry);
    }
}

/**
 * Kill every session of every kind under `folder`. Matching is by the entry's `folder` field rather
 * than a key prefix so a folder can't take down a sibling whose path merely starts with the same
 * characters. One `ps` snapshot is shared across the batch — see {@link snapshotProcessTable}.
 */
export function killFolderPanes({folder}: Readonly<{folder: string}>): void {
    const doomed = Array.from(panes.values()).filter((entry) => entry.folder === folder);
    if (doomed.length === 0) {
        return;
    }
    const processTable = snapshotProcessTable();
    doomed.forEach((entry) => {
        teardownPaneProcess(entry, {
            processTable,
        });
        removePane(entry);
    });
}

/**
 * Synchronously tear down every pane's process tree. Used on daemon shutdown, where the event loop
 * is about to stop and the deferred SIGKILL backstop in {@link killProcessTree} would never fire, so
 * the kill must be immediate.
 */
export function killAllPanes(): void {
    /**
     * Single `ps` snapshot for the whole sweep. With many sessions per folder this is the
     * difference between one blocking subprocess and dozens, which matters on the shutdown path
     * where only a ~100ms window exists before the process exits.
     */
    const processTable = snapshotProcessTable();
    panes.forEach((entry) => {
        teardownPaneProcess(entry, {
            immediate: true,
            processTable,
        });
    });
    panes.clear();
    scrollbackBudget.totalBytes = 0;
}

/** Whether a pid still names a running process. */
function isProcessAlive(pid: number): boolean {
    try {
        /** Signal 0 checks for existence without delivering anything. */
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

/**
 * Release the fd of every pane whose process is gone but whose exit was never reported.
 *
 * A pty exit normally arrives as an `onExit` event, which is where {@link releasePty} runs. That
 * event can go missing — node-pty only fires it once the master stream produces EIO, and on macOS
 * that stream sometimes stays quiet after the child dies. The pane then sits holding an fd forever
 * with nothing left to trigger a cleanup, which is how the daemon walks up to the 511-pty limit.
 * Checking the pid directly needs no cooperation from the stream.
 *
 * Subscribers are told the pane exited so a client that has been staring at a dead terminal learns
 * about it here rather than on its next attach.
 */
export function sweepDeadPanes(): void {
    panes.forEach((entry) => {
        if (!entry.pty || isProcessAlive(entry.pty.pid)) {
            return;
        }
        reapLog(
            `${paneKey(entry.folder, entry.kind, entry.sessionId)} released (pid ${entry.pty.pid} gone)`,
        );
        releasePty(entry.pty);
        entry.pty = undefined;
        /** Not a real exit status — the code never reached us. */
        entry.exitCode = -1;
        const message = `[pty ${entry.kind} for ${entry.folder} is gone]\r\n`;
        appendScrollback(entry, message);
        entry.subscribers.forEach((subscriber) => {
            subscriber.onData(message);
            subscriber.onExit(-1);
        });
    });
    sweepOrphanedPtys();
}

/**
 * Release every pty that no pane points at any more and whose process is gone.
 *
 * The loop above can only reach ptys the pane map still references, which makes it blind to exactly
 * the ones that strand an fd — see {@link livePtys}. This is the half that recovers them.
 *
 * A pty that fell out of the map while its process is still running is left alone: releasing it
 * SIGHUPs that process, and killing something on nothing more than a bookkeeping mismatch is worse
 * than holding one fd. The drift log below is how that case surfaces instead.
 */
function sweepOrphanedPtys(): void {
    const referenced = new Set(
        Array.from(panes.values(), (entry) => entry.pty).filter(check.isDefined),
    );
    livePtys.forEach((pty) => {
        if (referenced.has(pty) || isProcessAlive(pty.pid)) {
            return;
        }
        reapLog(`orphaned pty released (pid ${pty.pid})`);
        releasePty(pty);
    });
    /**
     * Anything still held but unreferenced is a live-process orphan the sweep above declined to
     * touch. Logging it every pass is deliberate: this is the signal that used to be invisible
     * right up until the daemon poisoned every spawn on the machine.
     */
    const stranded = livePtys.size - referenced.size;
    if (stranded > 0) {
        reapLog(`${livePtys.size} live ptys vs ${referenced.size} held by panes`);
    }
}

export function listAllPaneStatuses(): StatusEntry[] {
    let snapshotTime: number | undefined;
    return Array.from(panes.values(), ({folder, kind, sessionId, pty, lastOutputAt, exitCode}) => {
        snapshotTime ??= pty && Date.now();
        const hasRecentOutput =
            snapshotTime != undefined && snapshotTime - lastOutputAt < idleThreshold.milliseconds;
        const isRunningCommand = !!pty && paneShell.isRunningCommand(pty);
        /**
         * A quiet command prints nothing for a while, so output alone would call its pane idle.
         * Full-screen programs like `vim` or `less` count as running too.
         */
        const liveStatus = hasRecentOutput || isRunningCommand ? PaneStatus.Busy : PaneStatus.Idle;
        return {
            folder,
            kind,
            sessionId,
            status: pty ? liveStatus : exitCode == undefined ? PaneStatus.None : PaneStatus.Exited,
            isRunningCommand,
        };
    });
}
