import {readFileIfExists} from '@augment-vir/node';
import {writeFileAtomically} from 'agent-storm-util';
import {resolve} from 'node:path';
import {defineShape, parseJsonWithShape} from 'object-shape-tester';
import {
    releaseCoreVersionFileName,
    releaseDaemonProtocolVersionFileName,
} from './release-layout.js';

const releaseCoreVersionShape = defineShape({
    version: '',
});

/**
 * Records the `@agent-storm/core` version a release in `releaseDir` was built with.
 *
 * @category Util
 */
export async function writeReleaseCoreVersion({
    releaseDir,
    coreVersion,
}: Readonly<{releaseDir: string; coreVersion: string}>) {
    await writeFileAtomically({
        path: resolve(releaseDir, releaseCoreVersionFileName),
        contents: `${JSON.stringify(
            {
                version: coreVersion,
            } satisfies typeof releaseCoreVersionShape.runtimeType,
            undefined,
            4,
        )}\n`,
    });
}

/**
 * The `@agent-storm/core` version of the release in `releaseDir`. `undefined` when it has no
 * recorded version, which is how a release that isn't installed reads.
 *
 * @category Util
 */
export async function readReleaseCoreVersion(releaseDir: string) {
    const contents = await readFileIfExists(resolve(releaseDir, releaseCoreVersionFileName));
    return contents == undefined
        ? undefined
        : parseJsonWithShape(contents, releaseCoreVersionShape).version;
}

const releaseDaemonProtocolVersionShape = defineShape({
    version: 0,
});

/**
 * Records the pty daemon protocol version of the release in `releaseDir`.
 *
 * @category Util
 */
export async function writeReleaseDaemonProtocolVersion({
    releaseDir,
    daemonProtocolVersion,
}: Readonly<{releaseDir: string; daemonProtocolVersion: number}>) {
    await writeFileAtomically({
        path: resolve(releaseDir, releaseDaemonProtocolVersionFileName),
        contents: `${JSON.stringify(
            {
                version: daemonProtocolVersion,
            } satisfies typeof releaseDaemonProtocolVersionShape.runtimeType,
            undefined,
            4,
        )}\n`,
    });
}

/**
 * The pty daemon protocol version of the release in `releaseDir`. `undefined` for a release built
 * before releases recorded it.
 *
 * @category Util
 */
export async function readReleaseDaemonProtocolVersion(releaseDir: string) {
    const contents = await readFileIfExists(
        resolve(releaseDir, releaseDaemonProtocolVersionFileName),
    );
    return contents == undefined
        ? undefined
        : parseJsonWithShape(contents, releaseDaemonProtocolVersionShape).version;
}
