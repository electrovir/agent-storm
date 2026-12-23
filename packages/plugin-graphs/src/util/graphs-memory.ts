import {defineSetting} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {GraphsTimeRange} from './graphs-time.js';

/** The dashboard the Graphs tab last showed. Empty for the first one. */
export const selectedDashboardSetting = defineSetting<string>({
    key: 'agent-storm:graphs:selected-dashboard',
    defaultValue: '',
    parse(raw) {
        return raw;
    },
    serialize(value) {
        return value || undefined;
    },
});

export const timeRangeSetting = defineSetting<GraphsTimeRange>({
    key: 'agent-storm:graphs:time-range',
    defaultValue: GraphsTimeRange.Last24Hours,
    parse(raw) {
        return check.isEnumValue(raw, GraphsTimeRange) ? raw : GraphsTimeRange.Last24Hours;
    },
    serialize(value) {
        return value;
    },
});
