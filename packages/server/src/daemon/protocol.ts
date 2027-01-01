import {type PaneKind, type PaneStatus} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {Buffer} from 'node:buffer';

export enum FrameType {
    Data = 0,
    Control = 1,
}

const headerSize = 5;

function encodeFrame(type: FrameType, payload: string | Buffer): Buffer {
    const isText = check.isString(payload);
    const length = isText ? Buffer.byteLength(payload, 'utf8') : payload.length;
    const frame = Buffer.alloc(headerSize + length);
    frame.writeUInt8(type, 0);
    frame.writeUInt32BE(length, 1);
    if (isText) {
        frame.write(payload, headerSize, length, 'utf8');
    } else {
        frame.set(payload, headerSize);
    }
    return frame;
}

export function encodeControlFrame(message: unknown): Buffer {
    return encodeFrame(FrameType.Control, JSON.stringify(message));
}

export function encodeDataFrame(data: string | Buffer): Buffer {
    return encodeFrame(FrameType.Data, data);
}

export type ParsedFrame = {
    type: FrameType;
    payload: Buffer;
};

/** Emits complete frames as they arrive and keeps any unfinished frame for the next chunk. */
export class FrameDecoder {
    protected buffer: Buffer | undefined;
    protected bufferedLength = 0;

    public push(chunk: Buffer): ParsedFrame[] {
        const pending = this.buffer;
        const length = this.bufferedLength + chunk.length;
        let buffer = chunk;
        if (pending) {
            buffer = pending;
            if (length > pending.length) {
                const firstFrameEnd =
                    this.bufferedLength >= headerSize
                        ? headerSize + pending.readUInt32BE(1)
                        : Infinity;
                buffer = Buffer.alloc(
                    Math.max(length, Math.min(firstFrameEnd, pending.length * 2)),
                );
                pending.copy(buffer, 0, 0, this.bufferedLength);
            }
            chunk.copy(buffer, this.bufferedLength);
        }
        const frames: ParsedFrame[] = [];
        let offset = 0;
        while (length - offset >= headerSize) {
            const type = buffer.readUInt8(offset);
            const payloadStart = offset + headerSize;
            const frameEnd = payloadStart + buffer.readUInt32BE(offset + 1);
            if (length < frameEnd) {
                break;
            }
            if (check.isEnumValue(type, FrameType)) {
                const payload = buffer.subarray(payloadStart, frameEnd);
                frames.push({
                    type,
                    /** Copy socket-owned chunks and avoid retaining adjacent frames. */
                    payload:
                        pending && offset === 0 && frameEnd === buffer.length
                            ? payload
                            : Buffer.from(payload),
                });
            }
            offset = frameEnd;
        }
        this.bufferedLength = length - offset;
        if (!this.bufferedLength) {
            this.buffer = undefined;
        } else if (!pending || offset) {
            this.buffer = Buffer.from(buffer.subarray(offset, length));
        } else {
            this.buffer = buffer;
        }
        return frames;
    }
}

/**
 * Bumped whenever the daemon's wire contract changes in a way a mismatched backend can't tolerate.
 * Version 2 introduced `sessionId` on the pane key; a version-1 daemon silently ignores the field
 * and collapses every session of a folder+kind onto one PTY, so `ensureDaemon` restarts any daemon
 * that doesn't report at least this value. Version 4 answers a pty's OSC 10 / 11 color queries from
 * {@link TerminalColors}; an earlier daemon leaves them unanswered, which silently costs codex the
 * gray background behind its prompt. Version 3 was that same feature mid-landing — it declared the
 * colors on the wire without answering anything — so the gate has to reject it too. Version 5
 * reports {@link StatusEntry.isRunningCommand}, without which the review init command could be typed
 * into a shell that's busy running something else. Version 6 applies a requested environment to the
 * PTYs it spawns. Version 7 hosts the AI Chat's provider processes
 * ({@link DaemonAction.ProcessAttach}), which an earlier daemon rejects as unknown actions. Version
 * 8 strips Device Attributes and mode queries from the scrollback it replays on attach. Version 9
 * kills a hosted JSON-RPC process whose stdout line grows too long, where an earlier daemon drops
 * chunks from the middle of it.
 *
 * The version is reported on {@link StatusResponse} rather than through a dedicated action because
 * `Status` is the only introspection action every historical daemon understands — see
 * {@link DaemonAction.Shutdown} for why probing with a new action would be destructive.
 */
export const daemonProtocolVersion = 9;

export enum DaemonAction {
    Attach = 'attach',
    Status = 'status',
    Restart = 'restart',
    Kill = 'kill',
    /**
     * Kills one session's PTY, leaving its siblings in the same folder+kind alive. Unknown to
     * version-1 daemons, which is precisely why the version check must gate on `Status` first.
     */
    SessionKill = 'session-kill',
    Shutdown = 'shutdown',
    /**
     * Attaches to a process the daemon hosts outside any terminal, starting it first when the
     * handshake says how. Data frames carry its stdin and stdout.
     */
    ProcessAttach = 'process-attach',
    ProcessList = 'process-list',
    ProcessKill = 'process-kill',
}

/**
 * Id given to the first session of every folder+kind, and the value an empty/absent `sessionId`
 * resolves to. Shared between the daemon's pane pool and the backend's session store on purpose: if
 * the store minted a generated id for session 1 while the pool defaulted to something else, a
 * client that sent no `sessionId` would land on a second PTY that no tab points at — an invisible
 * session burning CPU.
 */
export const defaultSessionId = 'default';

/**
 * A terminal's default foreground and background, each six hex digits with no leading `#`. The
 * daemon holds them so it can answer a pty's OSC 10 / 11 color queries itself — see
 * `answerColorQueries` in `pty-pool.ts` for why the browser can't answer them in time.
 */
export type TerminalColors = {
    foreground: string;
    background: string;
};

export type AttachHandshake = {
    action: DaemonAction.Attach;
    folder: string;
    kind: PaneKind;
    /**
     * Identifies one session tab within a folder's pane. Empty resolves to the folder+kind's first
     * session, which keeps pre-multi-session callers (and any client that hasn't loaded its session
     * list yet) attaching to the same PTY they always did.
     */
    sessionId?: string | undefined;
    /**
     * Palette the attaching client renders with. Sent on every attach, so re-attaching after a
     * light ↔ dark flip is enough to correct the answer even without {@link ColorsNotification}.
     */
    colors?: TerminalColors | undefined;
    /**
     * Max scrollback lines to replay to this client on attach. When set, the daemon truncates the
     * pane's buffered scrollback to the last N lines before sending it. Omitted means replay the
     * full buffered scrollback.
     */
    scrollbackLimit?: number | undefined;
};

export type StatusHandshake = {
    action: DaemonAction.Status;
};

export type RestartHandshake = {
    action: DaemonAction.Restart;
    folder: string;
    kind: PaneKind;
    /** See {@link AttachHandshake.sessionId}. */
    sessionId?: string | undefined;
};

/** Kills every session of every kind under `folder`. */
export type KillHandshake = {
    action: DaemonAction.Kill;
    folder: string;
};

export type SessionKillHandshake = {
    action: DaemonAction.SessionKill;
    folder: string;
    kind: PaneKind;
    sessionId: string;
};

export type ShutdownHandshake = {
    action: DaemonAction.Shutdown;
};

/** How to start a hosted process. */
export type HostedProcessSpawn = {
    command: string;
    args: string[];
    cwd: string;
    env: Record<string, string>;
};

export type ProcessAttachHandshake = {
    action: DaemonAction.ProcessAttach;
    processId: string;
    /** Starts the process when none runs as `processId`. Unset fails the attach instead. */
    spawn?: HostedProcessSpawn | undefined;
    /**
     * The process writes JSON-RPC, one message per stdout line. Requests it sent that no stdin line
     * has answered yet are sent again to each newly attached client, since the client they went to
     * may have died before answering.
     */
    isJsonRpc?: boolean | undefined;
};

export type ProcessListHandshake = {
    action: DaemonAction.ProcessList;
};

export type ProcessKillHandshake = {
    action: DaemonAction.ProcessKill;
    processId: string;
};

export type ClientHandshake =
    | ProcessAttachHandshake
    | ProcessListHandshake
    | ProcessKillHandshake
    | AttachHandshake
    | StatusHandshake
    | RestartHandshake
    | KillHandshake
    | SessionKillHandshake
    | ShutdownHandshake;

export type StatusEntry = {
    folder: string;
    kind: PaneKind;
    /** Absent when reported by a version-1 daemon, which had no concept of sessions. */
    sessionId?: string | undefined;
    status: PaneStatus;
    /**
     * A shell pane's foreground process is something other than the shell. Absent from daemons
     * before version 5.
     */
    isRunningCommand?: boolean | undefined;
};

export type AttachResponse = {
    ok: true;
    isNew: boolean;
    /**
     * Whether a PTY is alive for this pane now that the attach is done. Absent from version-1
     * daemons, which reported nothing about spawn failures; callers treat that as "running" since
     * that was the old assumption.
     */
    isRunning?: boolean | undefined;
};

export type StatusResponse = {
    ok: true;
    panes: StatusEntry[];
    /**
     * Absent from version-1 daemons. {@link daemonProtocolVersion} explains why the version travels
     * on this response instead of its own action.
     */
    protocolVersion?: number | undefined;
};

export type ProcessAttachResponse = {
    ok: true;
    /** False when the process was already running, so the client is taking it over mid-flight. */
    isNew: boolean;
};

export type ProcessListResponse = {
    ok: true;
    processIds: string[];
};

/** Sent to a hosted process's attached client when the process ends. */
export type ProcessExitNotification = {
    type: 'process-exit';
    exitCode: number | null;
    signal: string | null;
    /** The end of what the process wrote to stderr. */
    stderr: string;
};

export type SimpleResponse = {
    ok: true;
};

export type ErrorResponse = {
    ok: false;
    error: string;
};

export type ExitNotification = {
    type: 'exit';
    exitCode: number | undefined;
};

/**
 * Sent from a daemon-client to the daemon over an already-attached socket. The daemon forwards the
 * dimensions to the underlying PTY so the spawned shell wraps at the right column.
 */
export type ResizeNotification = {
    type: 'resize';
    cols: number;
    rows: number;
};

/**
 * Sent from a daemon-client to the daemon over an already-attached socket when the client's palette
 * changes. The socket outlives a light ↔ dark flip, so without this the daemon would keep answering
 * color queries with the mode the pane was opened in.
 */
export type ColorsNotification = {
    type: 'colors';
    colors: TerminalColors;
};

/** Every control frame a daemon-client may send over an already-attached socket. */
export type AttachedNotification = ResizeNotification | ColorsNotification;
