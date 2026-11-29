import {definePlugin} from '@agent-storm/core/frontend';
import {metricsPluginId} from './metrics-api.js';
import {metricsActivity} from './ui/elements/metrics-activity.js';

export const metricsPlugin = definePlugin({
    id: metricsPluginId,
    name: 'Metrics',
    description:
        'Dashboards of AWS CloudWatch metrics and of the tokens and cost each Claude and OpenAI API key spends.',
    activities: [
        metricsActivity,
    ],
});
