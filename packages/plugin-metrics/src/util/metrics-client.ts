import {createPluginApiClient} from '@agent-storm/core/frontend';
import {metricsApi} from '../metrics-api.js';

/** Calls the Metrics plugin's server part. */
export const metricsClient = createPluginApiClient(metricsApi);
