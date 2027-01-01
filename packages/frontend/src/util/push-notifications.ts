import {
    isNotificationRouteShown,
    pushKeyEndpoint,
    pushSubscribeEndpoint,
    pushTestEndpoint,
    pushUnsubscribeEndpoint,
} from '@agent-storm/common';
import {fetchApi, localStorageClient} from '@agent-storm/core/frontend';
import {assertWrap, check} from '@augment-vir/assert';
import {randomString, type PartialWithUndefined} from '@augment-vir/common';
import {HttpMethod} from '@rest-vir/api';
import {checkValidShape, defineShape, optionalShape, unknownShape} from 'object-shape-tester';
import {serviceWorkerPath} from './service-worker.js';

const pushDataShape = defineShape({
    id: optionalShape('', {
        alsoUndefined: true,
    }),
    paths: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
});

/** Whether this device gets push notifications, or why it can't. */
export enum PushStatus {
    /** Browsers only allow push on https or localhost. */
    Insecure = 'insecure',
    Unsupported = 'unsupported',
    /** The user blocked notifications for this site in the browser or OS settings. */
    Denied = 'denied',
    Off = 'off',
    On = 'on',
}

const device = {
    id: '',
};

/**
 * This browser's id, made the first time it's read. The server pushes only to the one the user was
 * last looking at.
 */
export function ensureDeviceId() {
    if (!device.id) {
        /** Kept in memory too, so a browser that blocks storage still reports one id. */
        device.id = localStorageClient.deviceId.read() || randomString(32);
        localStorageClient.deviceId.write(device.id);
    }
    return device.id;
}

function hasPushApis() {
    return (
        'serviceWorker' in navigator && 'PushManager' in globalThis && 'Notification' in globalThis
    );
}

async function readSubscription() {
    const registration = await navigator.serviceWorker.getRegistration(serviceWorkerPath);
    return (await registration?.pushManager.getSubscription()) || undefined;
}

async function saveSubscription(subscription: Readonly<PushSubscription>) {
    const {endpoint, keys} = subscription.toJSON();
    await fetchApi(pushSubscribeEndpoint, HttpMethod.Post, {
        requestData: {
            endpoint: assertWrap.isDefined(endpoint),
            p256dh: assertWrap.isDefined(keys?.p256dh),
            auth: assertWrap.isDefined(keys?.auth),
            deviceId: ensureDeviceId(),
        },
    });
}

/** The VAPID public key's URL-safe base64, as the bytes `PushManager.subscribe` takes. */
function decodeVapidKey(publicKey: string) {
    const base64 = publicKey.replaceAll('-', '+').replaceAll('_', '/');
    return Uint8Array.from(
        atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')),
        (character) => {
            return character.codePointAt(0) ?? 0;
        },
    );
}

export async function readPushStatus() {
    if (!globalThis.isSecureContext) {
        return PushStatus.Insecure;
    } else if (!hasPushApis()) {
        return PushStatus.Unsupported;
    } else if (Notification.permission === 'denied') {
        return PushStatus.Denied;
    } else {
        return Notification.permission === 'granted' && (await readSubscription())
            ? PushStatus.On
            : PushStatus.Off;
    }
}

/**
 * Asks for permission and subscribes this device. Call it from a click: iOS only shows the
 * permission prompt for one.
 */
export async function enablePush() {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
        return await readPushStatus();
    }
    await navigator.serviceWorker.register(serviceWorkerPath, {
        scope: '/',
    });
    const registration = await navigator.serviceWorker.ready;
    const {publicKey} = await fetchApi(pushKeyEndpoint, HttpMethod.Get);
    /** A subscription made with another server's key can't be reused, so start fresh. */
    await (await registration.pushManager.getSubscription())?.unsubscribe();
    await saveSubscription(
        await registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: decodeVapidKey(publicKey),
        }),
    );
    return await readPushStatus();
}

export async function disablePush() {
    const subscription = await readSubscription();
    if (subscription) {
        await fetchApi(pushUnsubscribeEndpoint, HttpMethod.Post, {
            requestData: {
                endpoint: subscription.endpoint,
            },
        });
        await subscription.unsubscribe();
    }
    return await readPushStatus();
}

/** Resolves to an error message, empty once the push service accepted the test. */
export async function sendTestPush() {
    const subscription = await readSubscription();
    if (!subscription) {
        return 'Push notifications are off on this device.';
    }
    return (
        await fetchApi(pushTestEndpoint, HttpMethod.Post, {
            requestData: {
                endpoint: subscription.endpoint,
            },
        })
    ).errorMessage;
}

function isStringArray(value: unknown): value is string[] {
    return check.isArray(value) && value.every((entry) => check.isString(entry));
}

/** Closes this device's shown push notifications that `route` shows or whose id is in `ids`. */
export async function closePushNotifications({
    route,
    ids,
}: Readonly<
    PartialWithUndefined<{
        route: ReadonlyArray<string>;
        ids: ReadonlyArray<string>;
    }>
>) {
    if (!globalThis.isSecureContext || !hasPushApis()) {
        return;
    }
    const registration = await navigator.serviceWorker.getRegistration(serviceWorkerPath);
    (await registration?.getNotifications())
        ?.filter((notification) => {
            const data: unknown = notification.data;
            return (
                checkValidShape(data, pushDataShape) &&
                ((!!data.id && !!ids?.includes(data.id)) ||
                    (!!route &&
                        isStringArray(data.paths) &&
                        isNotificationRouteShown({
                            paths: data.paths,
                            route,
                        })))
            );
        })
        .forEach((notification) => notification.close());
}

/**
 * Hands this device's subscription to the server again, which forgets one the push service
 * rejected, and opens the app at the route a clicked notification asks for. Returns a function that
 * stops listening for those clicks and discards the result of a pending subscription lookup.
 */
export function startPushNotifications(navigate: (paths: ReadonlyArray<string>) => void) {
    if (!globalThis.isSecureContext || !hasPushApis()) {
        return () => {};
    }
    const lifecycle = new AbortController();
    function navigateOnClick(event: MessageEvent<unknown>) {
        const data: unknown = event.data;
        if (checkValidShape(data, pushDataShape) && isStringArray(data.paths)) {
            navigate(data.paths);
        }
    }
    navigator.serviceWorker.addEventListener('message', navigateOnClick, {
        signal: lifecycle.signal,
    });
    navigator.serviceWorker.startMessages();
    void readSubscription().then(async (subscription) => {
        if (!lifecycle.signal.aborted && subscription && Notification.permission === 'granted') {
            await saveSubscription(subscription);
        }
    });
    return () => lifecycle.abort();
}
