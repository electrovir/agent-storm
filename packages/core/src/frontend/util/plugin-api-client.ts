import {
    pluginCallEndpoint,
    pluginEventsHeartbeatInterval,
    pluginEventsWebSocket,
    type AnyPluginApiDefinition,
    type PluginCallRequest,
    type PluginCallResponse,
    type PluginEventData,
} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {extractErrorMessage, getOrSetFromMap, log, wait} from '@augment-vir/common';
import {HttpMethod, type ClientWebSocket, type WebSocketHostMessageType} from '@rest-vir/api';
import {type AnyDuration} from 'date-vir';
import {assertValidShape, type Shape} from 'object-shape-tester';
import {client, fetchApi} from './api-client.js';
import {ensureLoggedIn} from './auth.js';
import {reportClientError} from './client-error-log.js';
import {isDebugLogEnabled, logRequestTiming} from './debug-log.js';

type PluginEventListener = Readonly<{
    pluginId: string;
    event: string;
    shape: Shape;
    callback(data: unknown): void;
}>;

type PluginEventSubscribers = {
    listeners: Set<PluginEventListener>;
    snapshot: ReadonlyArray<PluginEventListener> | undefined;
};

type PluginEventsSocket = ClientWebSocket<typeof pluginEventsWebSocket>;

/** The one events socket every plugin's listeners share, open only while any listener is. */
const pluginEvents: {
    listenersByPlugin: Map<string, Map<string, PluginEventSubscribers>>;
    socket: Promise<PluginEventsSocket | undefined> | undefined;
    /** Run each time the socket opens again after having been closed. */
    reconnectListeners: ReadonlyArray<() => void>;
    hasConnected: boolean;
    /** Counts connection attempts, so a replaced socket's late messages and close are ignored. */
    connectionCount: number;
    /** `Date.now()` of the current socket's last message, or of its connection attempt. */
    lastMessageAt: number;
    silenceCheckTimer: ReturnType<typeof setInterval> | undefined;
} = {
    listenersByPlugin: new Map(),
    socket: undefined,
    reconnectListeners: [],
    hasConnected: false,
    connectionCount: 0,
    lastMessageAt: 0,
    silenceCheckTimer: undefined,
};

/** Several missed server heartbeats in a row. */
const silentSocketLimit = {
    milliseconds: pluginEventsHeartbeatInterval.milliseconds * 3,
} as const satisfies AnyDuration;

async function connectPluginEvents(): Promise<PluginEventsSocket | undefined> {
    pluginEvents.connectionCount += 1;
    const connection = pluginEvents.connectionCount;
    pluginEvents.lastMessageAt = Date.now();
    function isCurrent() {
        return connection === pluginEvents.connectionCount;
    }
    try {
        const csrfToken = await ensureLoggedIn();
        if (!isCurrent()) {
            return undefined;
        } else if (!pluginEvents.listenersByPlugin.size) {
            pluginEvents.socket = undefined;
            return undefined;
        }
        const socket = await client.connectWebSocket(pluginEventsWebSocket, {
            protocols: [
                csrfToken,
            ],
            listeners: {
                message({message}) {
                    if (!isCurrent()) {
                        return;
                    }
                    pluginEvents.lastMessageAt = Date.now();
                    const subscribers = pluginEvents.listenersByPlugin
                        .get(message.pluginId)
                        ?.get(message.event);
                    if (!subscribers) {
                        return;
                    }
                    /** Listeners can change the subscriptions during delivery. */
                    subscribers.snapshot ||= [...subscribers.listeners];
                    const validationResults = new Map<Shape, boolean>();
                    subscribers.snapshot.forEach(({shape, callback}) => {
                        if (
                            getOrSetFromMap(validationResults, shape, () => {
                                return isValidPluginEvent(message, shape);
                            })
                        ) {
                            runPluginListener(callback, message.data);
                        }
                    });
                },
                async close() {
                    if (!isCurrent()) {
                        return;
                    }
                    pluginEvents.socket = undefined;
                    await reconnectPluginEvents();
                },
            },
        });
        if (!isCurrent()) {
            await socket.close();
            return undefined;
        }
        if (pluginEvents.hasConnected) {
            pluginEvents.reconnectListeners.forEach((listener) => runPluginListener(listener));
        }
        pluginEvents.hasConnected = true;
        return socket;
    } catch (error) {
        if (!isCurrent()) {
            return undefined;
        }
        log.warning(`Can't open the plugin events socket: ${extractErrorMessage(error)}`);
        pluginEvents.socket = undefined;
        await reconnectPluginEvents();
        return undefined;
    }
}

async function reconnectPluginEvents() {
    if (!pluginEvents.listenersByPlugin.size) {
        return;
    }
    await wait({
        seconds: 2,
    });
    if (pluginEvents.listenersByPlugin.size && !pluginEvents.socket) {
        pluginEvents.socket = connectPluginEvents();
    }
}

/**
 * A socket the network drops without a closing handshake can go a long time without firing `close`,
 * and until it does the page gets no events and never reconnects. The server's heartbeat keeps a
 * working socket from going this quiet, so silence means the socket is gone.
 */
async function replaceSilentSocket() {
    const silentSocket = pluginEvents.socket;
    if (
        !pluginEvents.listenersByPlugin.size ||
        !silentSocket ||
        Date.now() - pluginEvents.lastMessageAt < silentSocketLimit.milliseconds
    ) {
        return;
    }
    log.warning('The plugin events socket went silent. Reconnecting.');
    pluginEvents.socket = connectPluginEvents();
    await (await silentSocket)?.close();
}

function addPluginEventListener(listener: PluginEventListener) {
    const listenersByEvent = getOrSetFromMap(
        pluginEvents.listenersByPlugin,
        listener.pluginId,
        () => new Map(),
    );
    const subscribers = getOrSetFromMap(listenersByEvent, listener.event, () => {
        return {
            listeners: new Set<PluginEventListener>(),
            snapshot: undefined,
        };
    });
    subscribers.listeners.add(listener);
    subscribers.snapshot = undefined;
    pluginEvents.socket ||= connectPluginEvents();
    pluginEvents.silenceCheckTimer ||= setInterval(() => {
        void replaceSilentSocket();
    }, pluginEventsHeartbeatInterval.milliseconds);
}

async function removePluginEventListener(listener: PluginEventListener) {
    const listenersByEvent = pluginEvents.listenersByPlugin.get(listener.pluginId);
    if (listenersByEvent) {
        const subscribers = listenersByEvent.get(listener.event);
        if (subscribers?.listeners.delete(listener)) {
            subscribers.snapshot = undefined;
            if (!subscribers.listeners.size) {
                listenersByEvent.delete(listener.event);
                if (!listenersByEvent.size) {
                    pluginEvents.listenersByPlugin.delete(listener.pluginId);
                }
            }
        }
    }
    if (pluginEvents.listenersByPlugin.size) {
        return;
    }
    clearInterval(pluginEvents.silenceCheckTimer);
    pluginEvents.silenceCheckTimer = undefined;
    const socketPromise = pluginEvents.socket;
    if (!socketPromise) {
        return;
    }
    const socket = await socketPromise;
    if (!pluginEvents.listenersByPlugin.size && pluginEvents.socket === socketPromise) {
        pluginEvents.socket = undefined;
        await socket?.close();
    }
}

function isValidPluginEvent(
    {pluginId, event, data}: Readonly<WebSocketHostMessageType<typeof pluginEventsWebSocket>>,
    shape: Readonly<Shape>,
) {
    try {
        assertValidShape(data, shape);
        return true;
    } catch (error) {
        const message = `Dropped a malformed '${event}' event from '${pluginId}': ${extractErrorMessage(error)}`;
        log.warning(message);
        reportClientError({
            error: new Error(message),
            source: 'plugin events',
        });
        return false;
    }
}

function reportPluginListenerError(error: unknown) {
    reportClientError({
        error,
        source: 'plugin event listener',
    });
}

function runPluginListener<Args extends unknown[]>(
    callback: (...args: Args) => unknown,
    ...args: Args
) {
    try {
        const result = callback(...args);
        if (check.isPromiseLike(result)) {
            void Promise.resolve(result).catch(reportPluginListenerError);
        }
    } catch (error) {
        reportPluginListenerError(error);
    }
}

/**
 * The browser side of a plugin's API: calls into its server part, and listens to the events it
 * sends. Both check what arrives against the API's shapes.
 */
export function createPluginApiClient<const Api extends AnyPluginApiDefinition>(api: Api) {
    return {
        async call<const Call extends keyof Api['calls'] & string>(
            call: Call,
            request: PluginCallRequest<Api, Call>,
        ): Promise<PluginCallResponse<Api, Call>> {
            const startedAt = performance.now();
            const pendingResult = fetchApi(pluginCallEndpoint, HttpMethod.Post, {
                requestData: {
                    pluginId: api.pluginId,
                    call,
                    request,
                },
            });
            /** Try/finally on the awaited call avoids the promise `.finally` creates. */
            let result: Awaited<typeof pendingResult>;
            try {
                result = await pendingResult;
            } finally {
                if (isDebugLogEnabled()) {
                    logRequestTiming({
                        name: `${api.pluginId}.${call}`,
                        startedAt,
                    });
                }
            }
            if ('errorMessage' in result) {
                throw new Error(result.errorMessage);
            }
            assertValidShape(result.response, api.calls[call].responseShape);
            return result.response;
        },
        /**
         * Runs `callback` with each `event` the plugin's server part sends until the returned
         * remover is called. Events sent while the socket reconnects are missed.
         */
        listen<const Event extends keyof Api['events'] & string>(
            event: Event,
            callback: (data: PluginEventData<Api, Event>) => void,
        ) {
            const listener: PluginEventListener = {
                pluginId: api.pluginId,
                event,
                shape: api.events[event],
                callback,
            };
            addPluginEventListener(listener);
            return () => removePluginEventListener(listener);
        },
        /**
         * Runs `callback` each time the events socket opens again after closing, so a caller can
         * re-read whatever the events it missed meanwhile would have changed. Doesn't keep the
         * socket open by itself.
         */
        listenToReconnect(callback: () => void) {
            pluginEvents.reconnectListeners = [
                ...pluginEvents.reconnectListeners,
                callback,
            ];
            return () => {
                pluginEvents.reconnectListeners = pluginEvents.reconnectListeners.filter(
                    (entry) => entry !== callback,
                );
            };
        },
    };
}
