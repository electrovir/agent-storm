import {createFullDateInUserTimezone, toLocaleString} from 'date-vir';
import {Observable} from 'element-vir';
import {localStorageClient, type HourCycle} from './local-storage-client.js';

/** This browser's Clock setting, which `vir-app` hands down as `AppContext`'s `hourCycle`. */
export function createHourCycleObservable() {
    const observable = new Observable<HourCycle | undefined>({
        defaultValue: localStorageClient.hourCycle.read(),
    });
    const destroyObservable = observable.destroy.bind(observable);
    const unsubscribe = localStorageClient.hourCycle.subscribe((hourCycle) => {
        observable.setValue(hourCycle);
    });
    return Object.assign(observable, {
        destroy() {
            unsubscribe();
            destroyObservable();
        },
    });
}

/**
 * Same as date-vir's `toLocaleString` in the user's timezone, but `hourCycle` is required, since
 * the browser's own default follows its language and ignores the OS's 24-hour setting. Pass
 * `AppContext`'s `hourCycle`, so the time re-renders when the user changes the setting.
 */
export function formatLocalTime(
    epochMilliseconds: number,
    options: Readonly<
        Omit<Intl.DateTimeFormatOptions, 'hourCycle'> & {
            hourCycle: HourCycle | undefined;
        }
    >,
) {
    return toLocaleString(createFullDateInUserTimezone(epochMilliseconds), options);
}
