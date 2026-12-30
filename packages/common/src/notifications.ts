import {type PartialWithUndefined, type SelectFrom} from '@augment-vir/common';
import {defineShape, optionalShape} from 'object-shape-tester';
import {type Settings} from './api.js';
import {type OwnerAudience} from './auth-api.js';
import {NotificationDelivery} from './enums.js';

/**
 * Something a plugin can notify the user of. The Settings modal lists each one that a running
 * plugin's `notificationTypes` holds.
 */
export type NotificationType = Readonly<{
    /** Prefixed by the owning plugin's id, so no two plugins' types can collide. */
    id: string;
    pluginId: string;
    label: string;
    description: string;
}> &
    PartialWithUndefined<{
        /** Off until the user turns it on, in-app and by push. */
        isOptIn: boolean;
    }>;

/**
 * Defines one of a plugin's notification types. Its id is `name` prefixed with the plugin's id, so
 * two plugins can use the same name.
 */
export function defineNotificationType({
    name,
    ...type
}: Readonly<
    Omit<NotificationType, 'id'> & {
        name: string;
    }
>): NotificationType {
    return {
        ...type,
        id: `${type.pluginId}:${name}`,
    };
}

/** What a plugin's server part hands `host.notify`. */
export type NotifyParams = Readonly<{
    type: NotificationType;
    title: string;
    /** The route a click on the notification opens, starting with an activity id. */
    paths: ReadonlyArray<string>;
}> &
    PartialWithUndefined<{
        body: string;
        /** What happened, shown above the title. */
        reason: string;
        /** The folder the notification is about, whose overrides in Settings then apply. */
        folder: string;
        /** Who gets it, for a notification about one account's record. Everyone, without one. */
        audience: OwnerAudience;
    }>;

/** One notification, as the server sends it to a window or a device. */
export const notificationShape = defineShape({
    /** Unique to this notification. */
    id: '',
    typeId: '',
    title: '',
    body: '',
    reason: optionalShape('', {
        alsoUndefined: true,
    }),
    /** The name of the repo the notification's folder belongs to. */
    folderName: optionalShape('', {
        alsoUndefined: true,
    }),
    paths: [
        '',
    ],
    /** Stays until the user dismisses it instead of hiding on its own. */
    isPersistent: false,
});

export type AppNotification = typeof notificationShape.runtimeType;

export function doNotificationRoutesMatch({
    paths,
    otherPaths,
}: Readonly<{paths: ReadonlyArray<string>; otherPaths: ReadonlyArray<string>}>) {
    return (
        paths.length === otherPaths.length &&
        paths.every((path, index) => path === otherPaths[index])
    );
}

/**
 * Whether a window on `route` shows what a notification that opens `paths` is about. A
 * notification's route can end by repeating the segment before it, such as a Build thread's id to
 * pick that thread's chat tab, and the route without that tab pick still shows it.
 */
export function isNotificationRouteShown({
    paths,
    route,
}: Readonly<{
    paths: ReadonlyArray<string>;
    route: ReadonlyArray<string>;
}>) {
    return (
        route.every((segment, index) => segment === paths[index]) &&
        (paths.length === route.length ||
            (paths.length === route.length + 1 && paths.at(-1) === route.at(-1)))
    );
}

/** Whether the user changed any notification setting from its default. */
export function hasNotificationEdits({
    muteNotifications,
    notifications,
    folderNotifications,
}: Readonly<
    SelectFrom<Settings, {muteNotifications: true; notifications: true; folderNotifications: true}>
>) {
    return !!muteNotifications || !!notifications?.length || !!folderNotifications?.length;
}

const defaultChoices: Readonly<
    Record<
        NotificationDelivery,
        (type: Readonly<SelectFrom<NotificationType, {isOptIn: true}>>) => boolean
    >
> = {
    [NotificationDelivery.InApp](type) {
        return !type.isOptIn;
    },
    [NotificationDelivery.Persistent]() {
        return false;
    },
    [NotificationDelivery.Push](type) {
        return !type.isOptIn;
    },
};

/** Whether `delivery` is on for `type` when the user hasn't chosen. */
export function isNotificationOnByDefault({
    type,
    delivery,
}: Readonly<{
    type: Readonly<SelectFrom<NotificationType, {isOptIn: true}>>;
    delivery: NotificationDelivery;
}>) {
    return defaultChoices[delivery](type);
}

/**
 * Whether the user gets `type`'s notifications by `delivery`. `folders` are the folders whose
 * overrides apply, nearest first: a worktree, then its repo. A folder's choice beats the global
 * one, which beats the type's default.
 */
export function isNotificationEnabled({
    settings,
    type,
    delivery,
    folders,
}: Readonly<{
    settings: Readonly<SelectFrom<Settings, {notifications: true; folderNotifications: true}>>;
    type: Readonly<SelectFrom<NotificationType, {id: true; isOptIn: true}>>;
    delivery: NotificationDelivery;
    folders: ReadonlyArray<string>;
}>) {
    const folderChoice = folders
        .map((folder) => {
            return (settings.folderNotifications || []).find((entry) => {
                return (
                    entry.folder === folder &&
                    entry.typeId === type.id &&
                    entry.delivery === delivery
                );
            });
        })
        .find((entry) => !!entry);
    const globalChoice = (settings.notifications || []).find((entry) => {
        return entry.typeId === type.id && entry.delivery === delivery;
    });
    return (
        (folderChoice || globalChoice)?.isEnabled ??
        isNotificationOnByDefault({
            type,
            delivery,
        })
    );
}
