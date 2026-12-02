import {createPluginApiClient} from '@agent-storm/core/frontend';
import {filesApi} from '../files-api.js';

/** Calls the Files plugin's server part. */
export const filesClient = createPluginApiClient(filesApi);
