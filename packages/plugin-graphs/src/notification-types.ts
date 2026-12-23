import {defineNotificationType, type NotificationType} from '@agent-storm/common';
import {graphsPluginId} from './graphs-api.js';

/** What the Graphs plugin can notify the user of. */
export enum GraphsNotificationName {
    AwsSignIn = 'awsSignIn',
}

export const graphsNotificationTypes: Readonly<Record<GraphsNotificationName, NotificationType>> = {
    [GraphsNotificationName.AwsSignIn]: defineNotificationType({
        name: GraphsNotificationName.AwsSignIn,
        pluginId: graphsPluginId,
        label: 'AWS sign-in needed',
        description: "A CloudWatch source's AWS profile needs you to sign in again.",
    }),
};
