import {defineNotificationType, type NotificationType} from '@agent-storm/common';
import {metricsPluginId} from './metrics-api.js';

/** What the Metrics plugin can notify the user of. */
export enum MetricsNotificationName {
    AwsSignIn = 'awsSignIn',
}

export const metricsNotificationTypes: Readonly<Record<MetricsNotificationName, NotificationType>> =
    {
        [MetricsNotificationName.AwsSignIn]: defineNotificationType({
            name: MetricsNotificationName.AwsSignIn,
            pluginId: metricsPluginId,
            label: 'AWS sign-in needed',
            description: "A CloudWatch source's AWS profile needs you to sign in again.",
        }),
    };
