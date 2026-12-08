import {type MaybePromise} from '@augment-vir/common';
import {readFile, stat} from 'node:fs/promises';
import {frontendIndexPath} from './file-paths.js';

const frontendBuildCache: {
    current: Readonly<{revision: string; buildId: MaybePromise<string>}> | undefined;
    inFlightRead: Promise<string> | undefined;
} = {
    current: undefined,
    inFlightRead: undefined,
};

async function readFrontendIndexRevision() {
    const index = await stat(frontendIndexPath, {
        bigint: true,
    }).catch(() => undefined);
    return index?.isFile()
        ? `${index.dev}:${index.ino}:${index.mtimeNs}:${index.ctimeNs}:${index.size}`
        : undefined;
}

/**
 * The entry script `index.html` loads in the frontend build being served, which changes whenever a
 * build changes any of its code. Empty while `index.html` is missing or half written.
 */
export function readFrontendBuildId() {
    frontendBuildCache.inFlightRead ??= readFrontendBuildIdNow();
    return frontendBuildCache.inFlightRead;
}

async function readFrontendBuildIdNow() {
    const revision = await readFrontendIndexRevision().finally(() => {
        frontendBuildCache.inFlightRead = undefined;
    });
    if (revision == undefined) {
        return '';
    }
    const cached = frontendBuildCache.current;
    if (cached?.revision === revision) {
        return cached.buildId;
    }
    const pending = {
        revision,
        buildId: readFile(frontendIndexPath, 'utf8')
            .then(async (indexHtml) => {
                const buildId =
                    /<script type="module"[^>]*\ssrc="([^"]+)"/.exec(indexHtml)?.[1] || '';
                /**
                 * Checking the revision again after the read drops an id read while a build was
                 * rewriting `index.html`.
                 */
                return buildId && (await readFrontendIndexRevision()) === revision ? buildId : '';
            })
            .catch(() => ''),
    };
    frontendBuildCache.current = pending;
    const buildId = await pending.buildId;
    if (frontendBuildCache.current === pending) {
        frontendBuildCache.current = buildId
            ? {
                  revision,
                  buildId,
              }
            : undefined;
    }
    return buildId;
}
