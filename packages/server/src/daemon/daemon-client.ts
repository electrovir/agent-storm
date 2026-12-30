import {PaneKind} from '@agent-storm/common';
import {awaitedForEach, getEnumValues, wrapPromiseInTimeout} from '@augment-vir/common';
import {tracePerfSpan} from 'agent-storm-util';
import {type AnyDuration} from 'date-vir';
import {createConnection, type Socket} from 'node:net';
import {daemonSocket} from '../file-paths.js';
import {assertSessionVisible} from '../sessions.js';
import {
    DaemonAction,
    defaultSessionId,
    encodeControlFrame,
    encodeDataFrame,
    FrameDecoder,
    FrameType,
    type AttachResponse,
    type ClientHandshake,
    type ColorsNotification,
    type ErrorResponse,
    type ExitNotification,
    type HostedProcessSpawn,
    type ProcessAttachResponse,
    type ProcessExitNotification,
    type ProcessListResponse,
    type ResizeNotification,
    type SimpleResponse,
    type StatusEntry,
    type StatusResponse,
    type TerminalColors,
} from './protocol.js';

export async function connectToDaemon(socketPath = daemonSocket.path) {
    const socket = createConnection(socketPath);
    try {
        return await wrapPromiseInTimeout(
            {
                seconds: 1,
            },
            new Promise<Socket>((resolve, reject) => {
                function rejectOnClose() {
                    reject(new Error('PTY daemon closed the socket before connecting.'));
                }
                socket.once('connect', () => {
                    socket.off('close', rejectOnClose);
                    resolve(socket);
                });
                socket.once('error', reject);
                socket.once('close', rejectOnClose);
            }),
            'Timed out connecting to the PTY daemon',
        );
    } catch (error) {
        socket.destroy();
        throw error;
    }
}

/**
 * How long the daemon gets to answer a handshake. It answers every action synchronously, so running
 * past this means it is wedged, and waiting longer would only hang whatever request is waiting on
 * it.
 */
const daemonReplyTimeout: AnyDuration = {
    seconds: 10,
};

/**
 * Sends `handshake` over an already-connected `socket` and resolves with the daemon's first control
 * frame. Rejects on an error reply, when the socket closes first, or past `timeout`. The socket is
 * destroyed either way, since every action but `Attach` gets exactly one reply.
 */
export function requestDaemonReply<Response extends {ok: true}>(
    options: Parameters<typeof readDaemonReply>[0],
) {
    return tracePerfSpan(`daemon ${options.handshake.action}`, () => {
        return readDaemonReply<Response>(options);
    });
}

async function readDaemonReply<Response extends {ok: true}>({
    socket,
    handshake,
    timeout,
}: Readonly<{
    socket: Socket;
    handshake: Readonly<ClientHandshake>;
    timeout: Readonly<AnyDuration>;
}>) {
    const decoder = new FrameDecoder();
    try {
        return await wrapPromiseInTimeout(
            timeout,
            new Promise<Response>((resolve, reject) => {
                socket.on('data', (chunk) => {
                    const controlFrame = decoder
                        .push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
                        .find((frame) => frame.type === FrameType.Control);
                    if (!controlFrame) {
                        return;
                    }
                    const parsed = JSON.parse(controlFrame.payload.toString('utf-8')) as
                        | Response
                        | ErrorResponse;
                    if (parsed.ok) {
                        resolve(parsed);
                    } else {
                        reject(new Error(parsed.error));
                    }
                });
                socket.once('error', reject);
                socket.once('close', () => {
                    reject(
                        new Error(
                            `PTY daemon closed the socket before answering ${handshake.action}.`,
                        ),
                    );
                });
                socket.write(encodeControlFrame(handshake));
            }),
            `PTY daemon did not answer ${handshake.action}`,
        );
    } finally {
        socket.destroy();
    }
}

async function singleShot<Response extends {ok: true}>(
    handshake: Readonly<ClientHandshake>,
    socketPath?: string,
) {
    return await requestDaemonReply<Response>({
        socket: await connectToDaemon(socketPath),
        handshake,
        timeout: daemonReplyTimeout,
    });
}

const supportedPaneKinds = new Set(getEnumValues(PaneKind));

function isSupportedPane({kind}: Readonly<StatusEntry>) {
    return supportedPaneKinds.has(kind);
}

export async function fetchPaneStatuses(): Promise<StatusEntry[]> {
    const {panes} = await singleShot<StatusResponse>({
        action: DaemonAction.Status,
    });
    /**
     * A daemon started by a release that still had AI terminal tabs reports their panes until
     * {@link killLegacyPanes} kills them.
     */
    return panes.every(isSupportedPane) ? panes : panes.filter(isSupportedPane);
}

/**
 * Kills each pane whose kind this release no longer has: the AI terminal tabs of a release before
 * Build replaced them. The daemon outlives release updates, so they otherwise keep running unseen,
 * and a Build thread converted from one would resume the Claude session it still holds.
 */
export async function killLegacyPanes() {
    const response = await singleShot<StatusResponse>({
        action: DaemonAction.Status,
    });
    /** One at a time: an older daemon takes a blocking process table snapshot for each kill. */
    await awaitedForEach(
        response.panes.filter((pane) => !isSupportedPane(pane)),
        async (pane) => {
            await killPaneSession({
                folder: pane.folder,
                kind: pane.kind,
                sessionId: pane.sessionId || defaultSessionId,
            });
        },
    );
}

/**
 * Read the running daemon's wire-contract version. Probes with `Status` because that is the only
 * introspection action every historical daemon understands — a version-1 daemon treats any
 * unrecognized action as "shutdown" and would kill every pane before we learned anything. A daemon
 * that answers without the field is version 1.
 */
export async function fetchDaemonProtocolVersion(): Promise<number> {
    const response = await singleShot<StatusResponse>({
        action: DaemonAction.Status,
    });
    return response.protocolVersion ?? 1;
}

export async function restartPane({
    folder,
    kind,
    sessionId,
}: Readonly<{
    folder: string;
    kind: PaneKind;
    sessionId?: string | undefined;
}>): Promise<void> {
    await assertSessionVisible({
        folder,
        kind,
        sessionId,
    });
    await singleShot<SimpleResponse>({
        action: DaemonAction.Restart,
        folder,
        kind,
        sessionId,
    });
}

export async function killPaneSession({
    folder,
    kind,
    sessionId,
}: Readonly<{
    folder: string;
    kind: PaneKind;
    sessionId: string;
}>): Promise<void> {
    await singleShot<SimpleResponse>({
        action: DaemonAction.SessionKill,
        folder,
        kind,
        sessionId,
    });
}

export async function killFolderPanes({folder}: Readonly<{folder: string}>): Promise<void> {
    await singleShot<SimpleResponse>({
        action: DaemonAction.Kill,
        folder,
    });
}

export async function listHostedProcessIds() {
    const response = await singleShot<ProcessListResponse>({
        action: DaemonAction.ProcessList,
    });
    return response.processIds;
}

export async function killHostedProcess(processId: string): Promise<void> {
    await singleShot<SimpleResponse>({
        action: DaemonAction.ProcessKill,
        processId,
    });
}

/**
 * Attaches to the daemon-hosted process `processId`, starting it from `spawn` when none runs.
 * `onExit` also fires, without an exit code, when the daemon drops the connection for any other
 * reason, such as another attach taking the process over. It never fires after `detach`.
 */
export async function attachHostedProcess({
    processId,
    spawn,
    isJsonRpc,
    onStdout,
    onExit,
}: Readonly<{
    processId: string;
    spawn: Readonly<HostedProcessSpawn>;
    isJsonRpc?: boolean | undefined;
    onStdout: (data: Buffer) => void;
    onExit: (exit: Readonly<Omit<ProcessExitNotification, 'type'>>) => void;
}>) {
    const socket = await connectToDaemon();
    const decoder = new FrameDecoder();
    const state = {
        isResponded: false,
        isClosed: false,
    };
    function close(exit: Readonly<Omit<ProcessExitNotification, 'type'>>) {
        if (state.isClosed) {
            return;
        }
        state.isClosed = true;
        socket.destroy();
        onExit(exit);
    }

    socket.write(
        encodeControlFrame({
            action: DaemonAction.ProcessAttach,
            processId,
            spawn,
            isJsonRpc,
        }),
    );

    const response = await wrapPromiseInTimeout(
        daemonReplyTimeout,
        new Promise<ProcessAttachResponse>((resolve, reject) => {
            socket.on('data', (chunk) => {
                decoder
                    .push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
                    .forEach((frame) => {
                        if (frame.type === FrameType.Data) {
                            onStdout(frame.payload);
                            return;
                        }
                        const parsed = JSON.parse(frame.payload.toString('utf-8')) as
                            | ProcessAttachResponse
                            | ErrorResponse
                            | ProcessExitNotification;
                        if ('type' in parsed) {
                            close(parsed);
                        } else if (parsed.ok) {
                            state.isResponded = true;
                            resolve(parsed);
                        } else {
                            reject(new Error(parsed.error));
                        }
                    });
            });
            socket.once('error', reject);
            socket.once('close', () => {
                if (!state.isResponded) {
                    reject(new Error('Daemon socket closed before process attach response.'));
                    return;
                }
                close({
                    exitCode: null,
                    signal: null,
                    stderr: '',
                });
            });
        }),
        'PTY daemon did not answer process attach',
    ).catch((error: unknown) => {
        state.isClosed = true;
        socket.destroy();
        throw error;
    });

    return {
        isNew: response.isNew,
        write(data: Buffer | string) {
            if (!state.isClosed) {
                socket.write(encodeDataFrame(data));
            }
        },
        detach() {
            state.isClosed = true;
            socket.end();
        },
    };
}

export async function shutdownDaemon(socketPath?: string): Promise<void> {
    await singleShot<SimpleResponse>(
        {
            action: DaemonAction.Shutdown,
        },
        socketPath,
    );
}

export type PaneAttachment = Awaited<ReturnType<typeof attachPane>>;

export async function attachPane({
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
     * Palette this client renders with, forwarded to the daemon's attach handshake so it can answer
     * the pty's OSC 10 / 11 color queries.
     */
    colors?: Readonly<TerminalColors> | undefined;
    /**
     * Client-requested cap on replayed scrollback lines, forwarded to the daemon's attach
     * handshake. The daemon truncates the buffered scrollback to the last N lines before replaying
     * it.
     */
    scrollbackLimit?: number | undefined;
    onData: (data: string) => void;
    onExit: (exitCode: number | undefined) => void;
}>) {
    await assertSessionVisible({
        folder,
        kind,
        sessionId,
    });
    const socket = await connectToDaemon();
    const decoder = new FrameDecoder();

    socket.write(
        encodeControlFrame({
            action: DaemonAction.Attach,
            folder,
            kind,
            sessionId,
            colors,
            scrollbackLimit,
        }),
    );

    const handshakeState = {
        resolved: false,
    };

    const handshakeResult = await wrapPromiseInTimeout(
        daemonReplyTimeout,
        new Promise<AttachResponse>((resolve, reject) => {
            function handler(chunk: Buffer | string) {
                const frames = decoder.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                frames.forEach((frame) => {
                    if (handshakeState.resolved) {
                        routeFrame(frame);
                    } else if (frame.type === FrameType.Control) {
                        handshakeState.resolved = true;
                        const parsed = JSON.parse(frame.payload.toString('utf-8')) as
                            | AttachResponse
                            | ErrorResponse;
                        if (parsed.ok) {
                            resolve(parsed);
                        } else {
                            socket.end();
                            reject(new Error(parsed.error));
                        }
                    }
                });
            }
            function routeFrame(frame: {type: FrameType; payload: Buffer}) {
                if (frame.type === FrameType.Data) {
                    onData(frame.payload.toString('utf-8'));
                    return;
                }
                const parsed = JSON.parse(frame.payload.toString('utf-8')) as ExitNotification;
                onExit(parsed.exitCode);
            }
            socket.on('data', handler);
            socket.once('error', reject);
            socket.once('close', () => {
                if (handshakeState.resolved) {
                    onExit(undefined);
                } else {
                    reject(new Error('Daemon socket closed before handshake response.'));
                }
            });
        }),
        'PTY daemon did not answer attach',
    ).catch((error: unknown) => {
        socket.destroy();
        throw error;
    });

    return {
        isNew: handshakeResult.isNew,
        /** See {@link AttachResponse.isRunning}. */
        isRunning: handshakeResult.isRunning ?? true,
        write(data: string) {
            socket.write(encodeDataFrame(data));
        },
        resize({cols, rows}: Readonly<{cols: number; rows: number}>) {
            const notification: ResizeNotification = {
                type: 'resize',
                cols,
                rows,
            };
            socket.write(encodeControlFrame(notification));
        },
        /** See {@link ColorsNotification} for why the palette is re-sent on an open socket. */
        setColors(updatedColors: Readonly<TerminalColors>) {
            const notification: ColorsNotification = {
                type: 'colors',
                colors: updatedColors,
            };
            socket.write(encodeControlFrame(notification));
        },
        close() {
            socket.end();
        },
    };
}
