import {type MaybePromise} from '@augment-vir/common';
import {type BigIntStats} from 'node:fs';
import {readFile, stat} from 'node:fs/promises';
import {frontendIndexPath} from './file-paths.js';

const frontendBuildCache: {
    current: Readonly<{revision: Readonly<BigIntStats>; buildId: MaybePromise<string>}> | undefined;
    inFlightRead: Promise<string> | undefined;
} = {
    current: undefined,
    inFlightRead: undefined,
};

function isSameFrontendIndexRevision({
    current,
    expected,
}: Readonly<{
    current: Readonly<BigIntStats>;
    expected: Readonly<BigIntStats>;
}>) {
    return (
        current.dev === expected.dev &&
        current.ino === expected.ino &&
        current.mtimeNs === expected.mtimeNs &&
        current.ctimeNs === expected.ctimeNs &&
        current.size === expected.size
    );
}

const frontendIndexStatOptions = {
    bigint: true,
} as const;

/**
 * Resolves `undefined` when the read was stale or failed, so the result isn't cached. Resolves `''`
 * when `index.html` has no module script, which is cached like any other id.
 */
async function readBuildIdForRevision(revision: Readonly<BigIntStats>) {
    try {
        const indexHtml = await readFile(frontendIndexPath, 'utf8');
        const buildId = /<script type="module"[^>]*\ssrc="([^"]+)"/.exec(indexHtml)?.[1];
        /** Checking after the read drops an id read while a build was rewriting `index.html`. */
        const current = await stat(frontendIndexPath, frontendIndexStatOptions);
        return current.isFile() &&
            isSameFrontendIndexRevision({
                current,
                expected: revision,
            })
            ? buildId || ''
            : undefined;
    } catch {
        return undefined;
    }
}

/**
 * The entry script `index.html` loads in the frontend build being served, which changes whenever a
 * build changes any of its code. Empty while `index.html` is missing or half written.
 */
export function readFrontendBuildId() {
    frontendBuildCache.inFlightRead ||= readFrontendBuildIdNow();
    return frontendBuildCache.inFlightRead;
}

async function readFrontendBuildIdNow() {
    let revision: BigIntStats;
    try {
        revision = await stat(frontendIndexPath, frontendIndexStatOptions);
        if (!revision.isFile()) {
            return '';
        }
    } catch {
        return '';
    } finally {
        frontendBuildCache.inFlightRead = undefined;
    }
    const cached = frontendBuildCache.current;
    if (
        cached &&
        isSameFrontendIndexRevision({
            current: cached.revision,
            expected: revision,
        })
    ) {
        return cached.buildId;
    }
    const pending = {
        revision,
        buildId: readBuildIdForRevision(revision).then((buildId) => {
            if (frontendBuildCache.current === pending) {
                frontendBuildCache.current =
                    buildId == undefined
                        ? undefined
                        : {
                              revision,
                              buildId,
                          };
            }
            return buildId || '';
        }),
    };
    frontendBuildCache.current = pending;
    return pending.buildId;
}
