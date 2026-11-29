import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {frontendDir} from './file-paths.js';

/**
 * The entry script `index.html` loads in the frontend build being served, which changes whenever a
 * build changes any of its code. Empty while `index.html` is missing or half written.
 */
export async function readFrontendBuildId() {
    const indexHtml = await readFile(resolve(frontendDir, 'index.html'), 'utf8').catch(() => '');
    return /<script type="module"[^>]*\ssrc="([^"]+)"/.exec(indexHtml)?.[1] || '';
}
