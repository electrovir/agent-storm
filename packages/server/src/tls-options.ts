import {extractErrorMessage, log, replaceExtension} from '@augment-vir/common';
import {readFile} from 'node:fs/promises';
import {loadSettings} from './settings.js';

/**
 * TLS material for the server, from the `tlsCertPath` setting, or undefined to stay on http. The
 * key is the file of the same name beside the certificate.
 */
export async function readTlsOptions() {
    const certPath = await loadSettings()
        .then((settings) => settings.tlsCertPath || '')
        .catch((error: unknown) => {
            log.warning(
                `Failed to load settings for TLS, serving without TLS: ${extractErrorMessage(error)}`,
            );
            return '';
        });
    if (!certPath) {
        return undefined;
    }
    const keyPath = replaceExtension({
        path: certPath,
        newExtension: '.key',
    });
    try {
        const [
            cert,
            key,
        ] = await Promise.all([
            readFile(certPath),
            readFile(keyPath),
        ]);
        return {
            cert,
            key,
        };
    } catch (error) {
        log.warning(
            `Serving over http: failed to read TLS cert "${certPath}" / key "${keyPath}": ${String(error)}`,
        );
        return undefined;
    }
}
