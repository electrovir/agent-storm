import {defineAppElement} from '@agent-storm/core/frontend';
import {getObjectTypedKeys, getOrSetFromMap} from '@augment-vir/common';
import {convertDuration, DateUnit} from 'date-vir';
import {html} from 'element-vir';

const shortDurationFormatters = new Map<DateUnit, Intl.NumberFormat>();
const countdownClock: {
    listeners: Map<HTMLElement, (now: number) => void>;
    intervalId: ReturnType<typeof setInterval> | undefined;
} = {
    listeners: new Map(),
    intervalId: undefined,
};

function toShortDuration(milliseconds: number) {
    const totals = {
        [DateUnit.Day]: convertDuration(
            {
                milliseconds,
            },
            {
                days: true,
            },
        ).days,
        [DateUnit.Hour]: convertDuration(
            {
                milliseconds,
            },
            {
                hours: true,
            },
        ).hours,
        [DateUnit.Minute]: convertDuration(
            {
                milliseconds,
            },
            {
                minutes: true,
            },
        ).minutes,
        [DateUnit.Second]: convertDuration(
            {
                milliseconds,
            },
            {
                seconds: true,
            },
        ).seconds,
    };
    const unit = getObjectTypedKeys(totals).find((key) => totals[key] >= 1) || DateUnit.Second;
    return getOrSetFromMap(shortDurationFormatters, unit, () => {
        return new Intl.NumberFormat(undefined, {
            style: 'unit',
            unit,
            unitDisplay: 'narrow',
            maximumFractionDigits: 0,
        });
    }).format(totals[unit]);
}

/** How long until `time` in its largest unit, such as `5m`, kept current. `0s` once it passes. */
export const VirBotsTimeUntil = defineAppElement<{
    /** Epoch milliseconds. */
    time: number;
}>()({
    tagName: 'vir-bots-time-until',
    state() {
        return {
            now: Date.now(),
        };
    },
    init({host, updateState}) {
        countdownClock.listeners.set(host, (now) => {
            updateState({
                now,
            });
        });
        if (countdownClock.intervalId != undefined) {
            return;
        }
        countdownClock.intervalId = setInterval(
            () => {
                const now = Date.now();
                countdownClock.listeners.forEach((update) => {
                    update(now);
                });
            },
            convertDuration(
                {
                    seconds: 5,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds,
        );
    },
    cleanup({host}) {
        countdownClock.listeners.delete(host);
        if (!countdownClock.listeners.size) {
            clearInterval(countdownClock.intervalId);
            countdownClock.intervalId = undefined;
        }
    },
    render({inputs, state}) {
        return html`
            ${toShortDuration(Math.max(0, inputs.time - state.now))}
        `;
    },
});
