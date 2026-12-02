import {createPluginApiClient} from '@agent-storm/core/frontend';
import {linearApi} from '../linear-api.js';

/** Calls the Linear plugin's server part. */
export const linearClient = createPluginApiClient(linearApi);
