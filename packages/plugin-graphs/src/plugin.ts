import {definePlugin} from '@agent-storm/core/frontend';
import {getObjectTypedValues} from '@augment-vir/common';
import {graphsPluginId} from './graphs-api.js';
import {graphsNotificationTypes} from './notification-types.js';
import {graphsActivity} from './ui/elements/graphs-activity.js';

export const graphsPlugin = definePlugin({
    id: graphsPluginId,
    name: 'Graphs',
    description:
        'Dashboards of AWS CloudWatch metrics and of the tokens and cost each Claude and OpenAI API key spends.',
    activities: [
        graphsActivity,
    ],
    notificationTypes: getObjectTypedValues(graphsNotificationTypes),
});
