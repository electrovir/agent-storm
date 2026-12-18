/**
 * The worker side of `runSettingsFileInWorker`: runs one TS or JS settings file and posts its
 * export.
 */

import {assertWrap} from '@augment-vir/assert';
import {parseConfigContents} from 'config-vir';
import {parentPort, workerData} from 'node:worker_threads';

assertWrap.isDefined(parentPort).postMessage(
    await parseConfigContents({
        configPath: assertWrap.isString(workerData),
    }),
);
