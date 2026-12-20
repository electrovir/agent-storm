import {
    doNotificationRoutesMatch,
    isNotificationRouteShown,
    notificationsWebSocket,
    type AppNotification,
    type notificationWindowStateShape,
} from '@agent-storm/common';
import {client, ensureLoggedIn} from '@agent-storm/core/frontend';
import {extractErrorMessage, log, wait} from '@augment-vir/common';
import {type ClientWebSocket} from '@rest-vir/api';
import {ensureDeviceId} from './push-notifications.js';
import {router} from './router.js';

function isWindowActive() {
    return document.visibilityState === 'visible' && document.hasFocus();
}

/**
 * Listens for the server's notifications while the app is open, and tells the server whether the
 * user is looking at this window and which route it shows. Reconnects when the socket closes.
 * `onRouteSeen` gets the route each time the user is seen looking at it, so notifications that
 * point there can go away.
 */
export function startInAppNotifications({
    onNotification,
    onDismissed,
    onRouteSeen,
}: Readonly<{
    onNotification: (notification: AppNotification) => void;
    /** Gets dismissals from other windows and confirmations of this window's dismissals. */
    onDismissed: (dismissedIds: ReadonlyArray<string>) => void;
    onRouteSeen: (paths: ReadonlyArray<string>) => void;
}>) {
    const pendingDismissedIds = new Set<string>();
    const connection: {
        socket: ClientWebSocket<typeof notificationsWebSocket> | undefined;
        lastReportedState: Readonly<typeof notificationWindowStateShape.runtimeType> | undefined;
        isStopped: boolean;
        isReconnecting: boolean;
    } = {
        socket: undefined,
        lastReportedState: undefined,
        isStopped: false,
        isReconnecting: false,
    };

    function sendWindowState() {
        const isActive = isWindowActive();
        const deviceId = ensureDeviceId();
        const paths = router.readCurrentRoute().paths;
        const {socket, lastReportedState} = connection;
        const shouldReport =
            socket &&
            (lastReportedState?.isActive !== isActive ||
                lastReportedState.deviceId !== deviceId ||
                !doNotificationRoutesMatch({
                    paths,
                    otherPaths: lastReportedState.paths,
                }));
        if (!shouldReport && !isActive) {
            return;
        }
        const routeSnapshot = [...paths];
        if (shouldReport) {
            const windowState = {
                isActive,
                deviceId,
                paths: routeSnapshot,
            };
            socket.send(windowState);
            connection.lastReportedState = windowState;
        }
        if (isActive) {
            onRouteSeen(routeSnapshot);
        }
    }

    async function connect() {
        try {
            const csrfToken = await ensureLoggedIn();
            if (!needsConnection()) {
                return;
            }
            const socket = await client.connectWebSocket(notificationsWebSocket, {
                protocols: [
                    csrfToken,
                ],
                listeners: {
                    async open({webSocket}) {
                        if (connection.isStopped) {
                            await webSocket.close();
                        } else {
                            /** Saved toasts can arrive before `connectWebSocket` resolves. */
                            connection.socket = webSocket;
                            connection.lastReportedState = undefined;
                            if (pendingDismissedIds.size) {
                                webSocket.send({
                                    dismissedIds: [...pendingDismissedIds],
                                });
                            }
                        }
                    },
                    message({message}) {
                        if (connection.isStopped) {
                            return;
                        } else if ('dismissedIds' in message) {
                            for (const id of message.dismissedIds) {
                                pendingDismissedIds.delete(id);
                            }
                            onDismissed(message.dismissedIds);
                        } else if (!pendingDismissedIds.has(message.id)) {
                            onNotification(message);
                            /**
                             * The server skips a new notification for the route the user is looking
                             * at, but a saved one it replays on connect can still land on that
                             * route.
                             */
                            const paths = router.readCurrentRoute().paths;
                            if (
                                isWindowActive() &&
                                isNotificationRouteShown({
                                    paths: message.paths,
                                    route: paths,
                                })
                            ) {
                                onRouteSeen(paths);
                            }
                        }
                    },
                    async close() {
                        connection.socket = undefined;
                        await reconnect();
                    },
                },
            });
            if (!connection.isStopped && connection.socket === socket) {
                sendWindowState();
            }
        } catch (error) {
            if (connection.isStopped) {
                return;
            }
            log.warning(`Can't open the notifications socket: ${extractErrorMessage(error)}`);
            await reconnect();
        }
    }

    function needsConnection() {
        return !connection.isStopped && !connection.socket;
    }

    async function reconnect() {
        /**
         * A failed connect both fires the socket's `close` listener and rejects, and each calls
         * this. Without the guard every failure doubles the retry loops, and each loop opens its
         * own socket once the server is back, so every notification shows once per socket.
         */
        if (connection.isReconnecting || !needsConnection()) {
            return;
        }
        connection.isReconnecting = true;
        await wait({
            seconds: 2,
        });
        connection.isReconnecting = false;
        if (needsConnection()) {
            await connect();
        }
    }

    document.addEventListener('visibilitychange', sendWindowState);
    globalThis.addEventListener('focus', sendWindowState);
    globalThis.addEventListener('blur', sendWindowState);
    const stopRouteListener = router.listen(false, sendWindowState);
    void connect();

    return {
        stop() {
            connection.isStopped = true;
            pendingDismissedIds.clear();
            document.removeEventListener('visibilitychange', sendWindowState);
            globalThis.removeEventListener('focus', sendWindowState);
            globalThis.removeEventListener('blur', sendWindowState);
            stopRouteListener();
            void connection.socket?.close();
        },
        /** Reports these dismissals when connected and keeps them until the server replies. */
        sendDismissed(dismissedIds: ReadonlyArray<string>) {
            if (!connection.isStopped && dismissedIds.length) {
                for (const id of dismissedIds) {
                    pendingDismissedIds.add(id);
                }
                connection.socket?.send({
                    dismissedIds: [...dismissedIds],
                });
            }
        },
    };
}
