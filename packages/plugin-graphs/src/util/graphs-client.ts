import {createPluginApiClient} from '@agent-storm/core/frontend';
import {graphsApi} from '../graphs-api.js';

/** Calls the Graphs plugin's server part. */
export const graphsClient = createPluginApiClient(graphsApi);
