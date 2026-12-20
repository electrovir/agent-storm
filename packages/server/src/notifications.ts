import {
    doNotificationRoutesMatch,
    isInAudience,
    isNotificationEnabled,
    isNotificationRouteShown,
    NotificationDelivery,
    type AppNotification,
    type notificationsWebSocket,
    type notificationWindowStateShape,
    type NotifyParams,
    type PublicUser,
} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {
    awaitedFilter,
    extractErrorMessage,
    HttpStatus,
    log,
    mapEnumToObject,
    omitObjectKeys,
    type SelectFrom,
} from '@augment-vir/common';
import {readFileIfExists} from '@augment-vir/node';
import {
    CommonWebSocketState,
    type CommonWebSocket,
    type WebSocketHostMessageType,
} from '@rest-vir/api';
import {normalizePath, writeFileAtomically} from 'agent-storm-util';
import {convertDuration} from 'date-vir';
import {randomUUID} from 'node:crypto';
import {basename} from 'node:path';
import {defineShape, parseJsonWithShape} from 'object-shape-tester';
import {generateVAPIDKeys, sendNotification as sendWebPush, WebPushError} from 'web-push';
import {loadAppStateSnapshot, updateAppState, type AppState} from './app-state.js';
import {vapidKeysPath} from './file-paths.js';
import {findParentRepoPath} from './folder-info.js';
import {loadSettings} from './settings.js';
import {getUserStore} from './users-database.js';

const vapidKeysShape = defineShape({
    publicKey: '',
    privateKey: '',
});

type PushSubscriptionData = NonNullable<AppState['pushSubscriptions']>[number];

type NotificationMessage = WebSocketHostMessageType<typeof notificationsWebSocket>;

type NotificationSocket = Readonly<{
    readyState: CommonWebSocket['readyState'];
    send(message: NotificationMessage): void;
}>;

const pendingReplayMessages = new WeakMap<NotificationSocket, NotificationMessage[]>();
/** Dismissals a replay should skip while they are being saved. */
const pendingDismissals = new Set<ReadonlySet<string>>();

const notificationState: {
    vapidKeys: Promise<typeof vapidKeysShape.runtimeType> | undefined;
    /**
     * Each open window's socket, the account logged in there, whether the user is looking at that
     * window, and its route.
     */
    sockets: ReadonlyMap<
        NotificationSocket,
        Readonly<{
            user: Readonly<PublicUser>;
            windowState: Readonly<typeof notificationWindowStateShape.runtimeType>;
        }>
    >;
} = {
    vapidKeys: undefined,
    sockets: new Map(),
};

async function loadOrCreateVapidKeys() {
    const contents = await readFileIfExists(vapidKeysPath);
    if (contents != undefined) {
        return parseJsonWithShape(contents, vapidKeysShape);
    }
    const keys = generateVAPIDKeys();
    await writeFileAtomically({
        path: vapidKeysPath,
        contents: JSON.stringify(keys, undefined, 4),
        mode: 0o600,
    });
    return keys;
}

/** The server's VAPID keys. Created once and kept, since every subscription is tied to them. */
export async function readVapidKeys() {
    notificationState.vapidKeys ||= loadOrCreateVapidKeys().catch((error: unknown) => {
        notificationState.vapidKeys = undefined;
        throw error;
    });
    return await notificationState.vapidKeys;
}

/**
 * Records whether the user is looking at the window `socket` belongs to, and what it shows. A
 * window the user is looking at makes its device the one their push notifications go to.
 */
export async function setNotificationSocket({
    socket,
    user,
    windowState,
}: Readonly<{
    socket: NotificationSocket;
    user: Readonly<PublicUser>;
    windowState: Readonly<typeof notificationWindowStateShape.runtimeType>;
}>) {
    notificationState.sockets = new Map(notificationState.sockets).set(socket, {
        user,
        windowState,
    });
    if (windowState.isActive) {
        await updateAppState((state) => {
            return state.latestDeviceIds?.[user.id] === windowState.deviceId
                ? undefined
                : {
                      ...state,
                      latestDeviceIds: {
                          ...state.latestDeviceIds,
                          [user.id]: windowState.deviceId,
                      },
                  };
        });
    }
}

function sendSocketMessage(socket: NotificationSocket, message: Readonly<NotificationMessage>) {
    const pending = pendingReplayMessages.get(socket);
    if (pending) {
        pending.push(message);
    } else {
        socket.send(message);
    }
}

/** Shows `user`'s saved persistent toasts in the window that just connected with `socket`. */
export async function sendSavedNotifications({
    socket,
    user,
}: Readonly<{
    socket: NotificationSocket;
    user: Readonly<PublicUser>;
}>) {
    pendingReplayMessages.set(socket, []);
    try {
        const {notifications} = await loadAppStateSnapshot();
        const pending = pendingReplayMessages.get(socket);
        if (!pending || !notifications?.length) {
            return;
        }
        const pendingAtReplayStart = [...pending];
        const dismissals = [...pendingDismissals];
        notifications.forEach((notification) => {
            const hasPendingUpdate =
                dismissals.some((ids) => ids.has(notification.id)) ||
                pendingAtReplayStart.some((message) => {
                    return 'id' in message
                        ? message.id === notification.id ||
                              doNotificationRoutesMatch({
                                  paths: message.paths,
                                  otherPaths: notification.paths,
                              })
                        : message.dismissedIds.includes(notification.id);
                });
            if (
                !hasPendingUpdate &&
                isInAudience({
                    audience: notification.audience,
                    repoPath: notification.repoPath,
                    activity: notification.paths[0],
                    user,
                })
            ) {
                socket.send({
                    ...omitObjectKeys(notification, [
                        'audience',
                        'repoPath',
                    ]),
                    paths: [...notification.paths],
                });
            }
        });
    } finally {
        const pending = pendingReplayMessages.get(socket);
        pendingReplayMessages.delete(socket);
        pending?.forEach((message) => socket.send(message));
    }
}

/**
 * Confirms a dismissal to open windows once the saved list reflects it. The originating window uses
 * the confirmation to clear dismissals it was holding through a reconnect.
 */
export async function sendDismissedNotifications(dismissedIds: ReadonlyArray<string>) {
    const ids = new Set(dismissedIds);
    pendingDismissals.add(ids);
    try {
        const savedState = await updateAppState((state) => {
            return state.notifications?.some((notification) => ids.has(notification.id))
                ? {
                      ...state,
                      notifications: state.notifications.filter((notification) => {
                          return !ids.has(notification.id);
                      }),
                  }
                : undefined;
        });
        if (savedState == undefined) {
            return;
        }
        const message = {
            dismissedIds: [...ids],
        };
        notificationState.sockets.forEach((_windowState, socket) => {
            sendSocketMessage(socket, message);
        });
    } finally {
        pendingDismissals.delete(ids);
    }
}

/** Takes back the saved toasts of `type` that open `paths`, in every open window. */
export async function rescindNotifications({
    type,
    paths,
}: Readonly<SelectFrom<NotifyParams, {type: true; paths: true}>>) {
    const {notifications} = await loadAppStateSnapshot();
    if (!notifications) {
        return;
    }
    let dismissedIds: string[] | undefined;
    for (const notification of notifications) {
        if (
            notification.typeId === type.id &&
            doNotificationRoutesMatch({
                paths: notification.paths,
                otherPaths: paths,
            })
        ) {
            dismissedIds ||= [];
            dismissedIds.push(notification.id);
        }
    }
    if (dismissedIds) {
        await sendDismissedNotifications(dismissedIds);
    }
}

export function removeNotificationSocket(socket: NotificationSocket) {
    pendingReplayMessages.delete(socket);
    const sockets = new Map(notificationState.sockets);
    sockets.delete(socket);
    notificationState.sockets = sockets;
}

/** Saves `subscription`, replacing an earlier one with the same endpoint. */
export async function addPushSubscription(subscription: Readonly<PushSubscriptionData>) {
    await updateAppState((state) => {
        const subscriptions = state.pushSubscriptions || [];
        const matching = subscriptions.filter((entry) => entry.endpoint === subscription.endpoint);
        if (check.isLengthExactly(matching, 1) && check.deepEquals(matching[0], subscription)) {
            return undefined;
        }
        return {
            ...state,
            pushSubscriptions: [
                ...subscriptions.filter((entry) => {
                    return entry.endpoint !== subscription.endpoint;
                }),
                subscription,
            ],
        };
    });
}

export async function removePushSubscriptions(
    shouldRemove: (subscription: Readonly<PushSubscriptionData>) => boolean,
) {
    await updateAppState((state) => {
        const pushSubscriptions = (state.pushSubscriptions || []).filter((entry) => {
            return !shouldRemove(entry);
        });
        if (pushSubscriptions.length === (state.pushSubscriptions?.length ?? 0)) {
            return undefined;
        }
        return {
            ...state,
            pushSubscriptions,
        };
    });
}

/**
 * Sends a notification to one device. Resolves to an error message, empty once the device's push
 * service accepted it. A subscription the push service no longer knows is forgotten.
 */
async function pushToSubscription({
    subscription,
    payload,
}: Readonly<{
    subscription: Readonly<PushSubscriptionData>;
    payload: string;
}>) {
    const vapidKeys = await readVapidKeys();
    try {
        await sendWebPush(
            {
                endpoint: subscription.endpoint,
                keys: {
                    p256dh: subscription.p256dh,
                    auth: subscription.auth,
                },
            },
            payload,
            {
                vapidDetails: {
                    subject: 'https://github.com/electrovir/agent-storm',
                    publicKey: vapidKeys.publicKey,
                    privateKey: vapidKeys.privateKey,
                },
                TTL: convertDuration(
                    {
                        hours: 1,
                    },
                    {
                        seconds: true,
                    },
                ).seconds,
                urgency: 'high',
            },
        );
        return '';
    } catch (error) {
        /** Push services answer 404 or 410 for a subscription that expired or was revoked. */
        if (
            error instanceof WebPushError &&
            (error.statusCode === HttpStatus.NotFound || error.statusCode === HttpStatus.Gone)
        ) {
            await removePushSubscriptions((entry) => check.deepEquals(entry, subscription));
            return 'This device is no longer subscribed. Turn push notifications on again.';
        }
        return extractErrorMessage(error);
    }
}

/** Pushes a test notification to the device subscribed with `endpoint`. */
export async function sendTestPush(endpoint: string) {
    const subscription = (await loadAppStateSnapshot()).pushSubscriptions?.find((entry) => {
        return entry.endpoint === endpoint;
    });
    if (!subscription) {
        return 'This device is not subscribed. Turn push notifications on again.';
    }
    return await pushToSubscription({
        subscription,
        payload: JSON.stringify({
            id: randomUUID(),
            typeId: '',
            title: 'Agent Storm',
            body: 'Push notifications work on this device.',
            paths: [],
            isPersistent: false,
        } satisfies AppNotification),
    });
}

/** The folders whose notification overrides apply to `folder`, nearest first. */
function findOverrideFolders(folder: string) {
    const path = normalizePath(folder);
    const parentRepoPath = findParentRepoPath(path);
    return parentRepoPath
        ? [
              path,
              parentRepoPath,
          ]
        : [
              path,
          ];
}

/**
 * Shows a notification by each delivery the user's settings turn on for its type and folder. A push
 * is skipped if an active window is among the toast recipients, and otherwise goes only to the
 * device each recipient account last had an active window on, or to all its devices before it has
 * had one. Nothing is shown while the user is looking at a window that already shows the
 * notification's route.
 */
export async function sendNotification({
    type,
    folder,
    title,
    body,
    reason,
    paths,
    audience,
}: NotifyParams) {
    const settings = await loadSettings();
    const folders = folder ? findOverrideFolders(folder) : [];
    const repoPath = folders.at(-1);
    const openSockets = Array.from(notificationState.sockets).filter(
        ([
            socket,
            {user},
        ]) => {
            return (
                socket.readyState === CommonWebSocketState.Open &&
                isInAudience({
                    audience,
                    activity: paths[0],
                    repoPath,
                    user,
                })
            );
        },
    );
    const isRouteInView = openSockets.some(
        ([
            ,
            {windowState},
        ]) => {
            return (
                windowState.isActive &&
                isNotificationRouteShown({
                    paths,
                    route: windowState.paths,
                })
            );
        },
    );
    if (settings.muteNotifications || isRouteInView) {
        return;
    }
    const isEnabled = mapEnumToObject(NotificationDelivery, (delivery) => {
        return isNotificationEnabled({
            settings,
            type,
            delivery,
            folders,
        });
    });
    const notification: AppNotification = {
        id: randomUUID(),
        typeId: type.id,
        title,
        body: body || '',
        reason,
        folderName: folders.map((path) => basename(path)).at(-1),
        paths: [...paths],
        isPersistent: isEnabled[NotificationDelivery.Persistent],
    };
    const isSeenInApp =
        isEnabled[NotificationDelivery.InApp] &&
        openSockets.some(
            ([
                ,
                {windowState},
            ]) => windowState.isActive,
        );
    if (isEnabled[NotificationDelivery.InApp]) {
        openSockets.forEach(([socket]) => {
            sendSocketMessage(socket, notification);
        });
        /** Mirrors the toasts' own rule: a new toast replaces any toast for the same route. */
        await updateAppState((state) => {
            const retained = (state.notifications || []).filter((saved) => {
                return !(
                    saved.audience?.ownerUserId === audience?.ownerUserId &&
                    doNotificationRoutesMatch({
                        paths: saved.paths,
                        otherPaths: notification.paths,
                    })
                );
            });
            if (
                !notification.isPersistent &&
                retained.length === (state.notifications?.length ?? 0)
            ) {
                return undefined;
            }
            return {
                ...state,
                notifications: notification.isPersistent
                    ? [
                          ...retained.slice(-4),
                          {
                              ...notification,
                              audience,
                              repoPath,
                          },
                      ]
                    : retained,
            };
        });
    }
    if (!isEnabled[NotificationDelivery.Push] || isSeenInApp) {
        return;
    }
    const {pushSubscriptions, latestDeviceIds} = await loadAppStateSnapshot();
    if (!pushSubscriptions?.length) {
        return;
    }
    const userStore = await getUserStore();
    /** A device subscribed before accounts existed belongs to the admin that inherits those. */
    const subscriptions = await awaitedFilter(
        pushSubscriptions,
        async ({ownerUserId, deviceId}) => {
            const owner = await userStore.findOwner(ownerUserId);
            const latestDeviceId = owner && latestDeviceIds?.[owner.id];
            return (
                !!owner &&
                isInAudience({
                    audience,
                    activity: paths[0],
                    repoPath,
                    user: owner,
                }) &&
                (latestDeviceId == undefined || deviceId === latestDeviceId)
            );
        },
    );
    const payload = JSON.stringify(notification);
    const errors = await Promise.all(
        subscriptions.map((subscription) => {
            return pushToSubscription({
                subscription,
                payload,
            });
        }),
    );
    errors
        .filter(Boolean)
        .forEach((message) => log.warning(`A push notification failed: ${message}`));
}
