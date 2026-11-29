import {defineSetting} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {MetricsTimeRange} from './metrics-time.js';

/** The dashboard the Metrics tab last showed. Empty for the first one. */
export const selectedDashboardSetting = defineSetting<string>({
    key: 'agent-storm:metrics:selected-dashboard',
    defaultValue: '',
    parse(raw) {
        return raw;
    },
    serialize(value) {
        return value || undefined;
    },
});

export const timeRangeSetting = defineSetting<MetricsTimeRange>({
    key: 'agent-storm:metrics:time-range',
    defaultValue: MetricsTimeRange.Last24Hours,
    parse(raw) {
        return check.isEnumValue(raw, MetricsTimeRange) ? raw : MetricsTimeRange.Last24Hours;
    },
    serialize(value) {
        return value;
    },
});
