import {defineConfig} from '@virmator/test/configs/web-test-runner.config.base.mjs';
import {dirname} from 'path';
import {fileURLToPath, pathToFileURL} from 'url';

const baseConfig = defineConfig({
    coveragePercent: 100,
    packageRootDirPath: dirname(dirname(fileURLToPath(import.meta.url))),
    extraScreenshotOptions: {},
});

/** @type {import('@web/test-runner').TestRunnerConfig} */
const webTestRunnerConfig = {
    ...baseConfig,
    /** Each page has a fixed time to finish, and misses it when many load at once on a busy machine. */
    concurrentBrowsers: 1,
    concurrency: 1,
    /**
     * `src/server/` runs in Node, so its tests run there through `virmator test node`. So do the
     * tests that import the diff config (the whitespace fold's, the diff config's, and both diff
     * selection ones): `vscode-diff`'s package entry has no `linesDiffComputers` export in the
     * browsers this runner uses.
     */
    files: [
        baseConfig.files,
        '!src/server/**',
        '!src/util/diff-whitespace.test.ts',
        '!src/util/vscode-diff.test.ts',
        '!src/ui/elements/diff-selection.test.ts',
        '!src/ui/elements/diff-selection-at-line.test.ts',
    ].flat(),
    coverageConfig: {
        ...baseConfig.coverageConfig,
        exclude: [
            ...baseConfig.coverageConfig.exclude,
            'src/server/**',
        ],
    },
};

export default webTestRunnerConfig;

/** Log the full config if this file file is run directly as a script, for debugging. */
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
    console.info(JSON.stringify(webTestRunnerConfig, null, 4));
}
