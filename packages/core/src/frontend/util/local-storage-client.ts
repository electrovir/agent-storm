import {
    folderInfoShape,
    publicUserShape,
    savedRepoShape,
    settingsShape,
    tabSelectionShape,
} from '@agent-storm/common';
import {check, checkWrap} from '@augment-vir/assert';
import {clamp, omitObjectKeys, type PartialWithUndefined} from '@augment-vir/common';
import {
    checkValidShape,
    defineShape,
    optionalShape,
    recordShape,
    type ShapeInitType,
} from 'object-shape-tester';

type Listener<T> = (value: T) => void;

export type SettingConfig<T> = {
    key: string;
    defaultValue: T;
    parse: (raw: string) => T;
    serialize: (value: T) => string | undefined;
} & PartialWithUndefined<{
    /** Stored in `sessionStorage`, so each window keeps its own value through reloads. */
    isPerWindow: boolean;
}>;

export type Setting<T> = {
    readonly key: string;
    read(): T;
    write(value: T): void;
    clear(): void;
    subscribe(fn: Listener<T>): () => void;
};

export function defineSetting<T>(config: SettingConfig<T>): Setting<T> {
    const listeners = new Set<Listener<T>>();
    function notify(value: T) {
        listeners.forEach((fn) => fn(value));
    }
    function getStorage() {
        return config.isPerWindow ? globalThis.sessionStorage : globalThis.localStorage;
    }
    return {
        key: config.key,
        read() {
            try {
                const raw = getStorage().getItem(config.key);
                if (raw == undefined) {
                    return config.defaultValue;
                }
                return config.parse(raw);
            } catch {
                // localStorage may throw in private mode / sandboxed contexts.
                return config.defaultValue;
            }
        },
        write(value) {
            try {
                const serialized = config.serialize(value);
                if (serialized == undefined) {
                    getStorage().removeItem(config.key);
                } else {
                    getStorage().setItem(config.key, serialized);
                }
            } catch {
                // localStorage may throw in private mode / sandboxed contexts.
            }
            notify(value);
        },
        clear() {
            try {
                getStorage().removeItem(config.key);
            } catch {
                // localStorage may throw in private mode / sandboxed contexts.
            }
            notify(config.defaultValue);
        },
        subscribe(fn) {
            listeners.add(fn);
            return () => {
                listeners.delete(fn);
            };
        },
    };
}

/**
 * A selection remembered at three levels: this window's, the latest from any window in this
 * browser, and the server's, which every browser shares. Read and written through
 * `UiLayoutObservable`'s `readRemembered` and `rememberSelection`.
 */
export function defineRememberedSelection(key: string) {
    const config: SettingConfig<string | undefined> = {
        key,
        defaultValue: undefined,
        parse(raw) {
            return raw || undefined;
        },
        serialize(value) {
            return value || undefined;
        },
    };
    return {
        key,
        window: defineSetting({
            ...config,
            isPerWindow: true,
        }),
        browser: defineSetting(config),
    };
}

export type RememberedSelection = ReturnType<typeof defineRememberedSelection>;

const sidebarSnapshotShape = defineShape({
    user: optionalShape(publicUserShape, {
        alsoUndefined: true,
    }),
    folders: [
        folderInfoShape,
    ],
    repos: [
        savedRepoShape,
    ],
    settings: settingsShape,
});

export type SidebarSnapshot = typeof sidebarSnapshotShape.runtimeType;

export const sidebarWidth = {
    min: 180,
    max: 600,
    default: 280,
} as const;

export const scrollbackLimit = {
    min: 100,
    max: 100_000,
    default: 20_000,
} as const;

/** How a clock counts hours, as `Intl.DateTimeFormat`'s `hourCycle` option takes it. */
export enum HourCycle {
    H12 = 'h12',
    H23 = 'h23',
}

export type NumberBounds = Readonly<{
    min: number;
    max: number;
    default: number;
}>;

/** A number setting clamped into `bounds`, falling back to the default when it isn't a number. */
export function defineNumberSetting({
    key,
    bounds,
    isInteger,
}: Readonly<{
    key: string;
    bounds: NumberBounds;
}> &
    PartialWithUndefined<{
        isInteger: boolean;
    }>) {
    return defineSetting<number>({
        key,
        defaultValue: bounds.default,
        parse(raw) {
            const value = isInteger ? Math.round(Number.parseFloat(raw)) : Number.parseFloat(raw);
            return Number.isFinite(value) ? clamp(value, bounds) : bounds.default;
        },
        serialize(value) {
            return String(value);
        },
    });
}

export type FolderSetting<Value> = Setting<Partial<Record<string, Value>>> & {
    readFolder(folder: string): Value | undefined;
    /** `undefined` removes the folder's entry. */
    writeFolder(
        params: Readonly<{
            folder: string;
            value: Value | undefined;
        }>,
    ): void;
};

/**
 * One value per folder, keyed by absolute folder path. A stored map that doesn't match `valueShape`
 * is discarded on read, so a hand-edited or stale value falls back to the caller's default rather
 * than being trusted.
 */
export function defineFolderSetting<const ValueShape>({
    key,
    valueShape,
}: Readonly<{
    key: string;
    valueShape: ValueShape;
}>): FolderSetting<ShapeInitType<ValueShape>> {
    const mapShape = recordShape({
        keys: '',
        values: valueShape,
        partial: true,
    });
    type FolderValues = Partial<Record<string, ShapeInitType<ValueShape>>>;
    const cache: {
        snapshot: Readonly<{raw: string; values: FolderValues}> | undefined;
        stringMapWrite: FolderValues | undefined;
    } = {
        snapshot: undefined,
        stringMapWrite: undefined,
    };
    const setting = defineSetting<FolderValues>({
        key,
        defaultValue: {},
        parse(raw) {
            if (cache.snapshot?.raw === raw) {
                return cache.snapshot.values;
            }
            cache.snapshot = undefined;
            const parsed: unknown = JSON.parse(raw);
            const values = checkValidShape(parsed, mapShape) ? parsed : {};
            cache.snapshot = {
                raw,
                values,
            };
            return values;
        },
        serialize(value) {
            const isStringMapWrite = cache.stringMapWrite === value;
            cache.stringMapWrite = undefined;
            cache.snapshot = undefined;
            const raw = JSON.stringify(value);
            if (isStringMapWrite) {
                cache.snapshot = {
                    raw,
                    /** Subscribers receive the original map and can change it. */
                    values: {
                        ...value,
                    },
                };
            }
            return raw;
        },
    });

    function readSnapshot() {
        const values = setting.read();
        if (cache.snapshot && values !== cache.snapshot.values) {
            cache.snapshot = undefined;
        }
        return values;
    }

    return {
        ...setting,
        read() {
            return structuredClone(readSnapshot());
        },
        clear() {
            cache.snapshot = undefined;
            setting.clear();
        },
        readFolder(folder) {
            const values = readSnapshot();
            return Object.hasOwn(values, folder) ? structuredClone(values[folder]) : undefined;
        },
        writeFolder({folder, value}) {
            const values = readSnapshot();
            const updated =
                value == undefined
                    ? omitObjectKeys(values, [
                          folder,
                      ])
                    : {
                          ...values,
                          [folder]: value,
                      };
            /**
             * Strings come back from JSON unchanged and a caller can't mutate them, so `serialize`
             * can cache this map without parsing it.
             */
            if (
                cache.snapshot?.values === values &&
                check.isString(valueShape) &&
                (value == undefined || check.isString(value))
            ) {
                cache.stringMapWrite = updated;
            }
            setting.write(updated);
        },
    };
}

export const localStorageClient = {
    sidebarWidth: defineNumberSetting({
        key: 'agent-storm:sidebar-width',
        bounds: sidebarWidth,
    }),
    /**
     * The tab selection the last window to change one had in each folder, which a newly opened
     * window starts from.
     */
    tabSelectionByFolder: defineFolderSetting({
        key: 'agent-storm:tab-selection-by-folder',
        valueShape: tabSelectionShape,
    }),
    /**
     * The repos sidebar's last loaded data. A page reload (which the backend watchdog triggers
     * after any backend outage) renders this right away instead of an empty list.
     */
    sidebarSnapshot: defineSetting<SidebarSnapshot | undefined>({
        key: 'agent-storm:sidebar-snapshot',
        defaultValue: undefined,
        parse(raw) {
            const parsed: unknown = JSON.parse(raw);
            return checkValidShape(parsed, sidebarSnapshotShape) ? parsed : undefined;
        },
        serialize(value) {
            return value && JSON.stringify(value);
        },
    }),
    scrollbackLimit: defineNumberSetting({
        key: 'agent-storm:scrollback-limit',
        bounds: scrollbackLimit,
        isInteger: true,
    }),
    /** Tells the server which browser a window or push subscription is in. Empty until created. */
    deviceId: defineSetting<string>({
        key: 'agent-storm:device-id',
        defaultValue: '',
        parse(raw) {
            return raw;
        },
        serialize(value) {
            return value || undefined;
        },
    }),
    /** Undefined uses the browser language's own hour cycle. */
    hourCycle: defineSetting<HourCycle | undefined>({
        key: 'agent-storm:hour-cycle',
        defaultValue: undefined,
        parse(raw) {
            return checkWrap.isEnumValue(raw, HourCycle);
        },
        serialize(value) {
            return value;
        },
    }),
};
