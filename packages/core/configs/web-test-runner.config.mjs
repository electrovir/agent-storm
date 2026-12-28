import {defineConfig} from '@virmator/test/configs/web-test-runner.config.base.mjs';
import {dirname} from 'path';
import {fileURLToPath, pathToFileURL} from 'url';

const baseConfig = defineConfig({
    coveragePercent: 100,
    packageRootDirPath: dirname(dirname(fileURLToPath(import.meta.url))),
    extraScreenshotOptions: {},
});

/**
 * Playwright's WebKit on Windows intermittently fails to import `plugin-registry.test.ts`, the one
 * test that loads all of vira (about 2,000 modules), so Windows runs only Chromium and Firefox.
 * WebKit still runs on macOS and Linux.
 */
const browsers =
    process.platform === 'win32' && baseConfig.browsers.length > 1
        ? baseConfig.browsers.filter((browser) => browser.product !== 'webkit')
        : baseConfig.browsers;

/** @type {import('@web/test-runner').TestRunnerConfig} */
const webTestRunnerConfig = {
    ...baseConfig,
    browsers,
    /** Each page has a fixed time to finish, and misses it when many load at once on a busy machine. */
    concurrentBrowsers: 1,
    concurrency: 1,
};

export default webTestRunnerConfig;

/** Log the full config if this file file is run directly as a script, for debugging. */
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
    console.info(JSON.stringify(webTestRunnerConfig, null, 4));
}
