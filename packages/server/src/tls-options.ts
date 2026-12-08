import {extractErrorMessage, replaceExtension} from '@augment-vir/common';
import {createPrivateKey, X509Certificate} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {loadSettings} from './settings.js';

/**
 * The certificate at `certPath` and the key of the same name beside it. Throws why they can't serve
 * HTTPS: a missing file, a key that isn't the certificate's, or an expired certificate.
 */
export async function loadTlsOptions(certPath: string) {
    const keyPath = replaceExtension({
        path: certPath,
        newExtension: '.key',
    });
    const [
        cert,
        key,
    ] = await Promise.all([
        readFile(certPath),
        readFile(keyPath),
    ]);
    const certificate = new X509Certificate(cert);
    if (!certificate.checkPrivateKey(createPrivateKey(key))) {
        throw new Error(`${keyPath} isn't the key for ${certPath}.`);
    } else if (certificate.validToDate.getTime() < Date.now()) {
        throw new Error(`${certPath} expired on ${certificate.validTo}.`);
    } else {
        return {
            cert,
            key,
        };
    }
}

/** TLS material from the `tlsCertPath` setting, or why there's none. */
export async function readTlsOptions() {
    try {
        const {tlsCertPath} = await loadSettings();
        if (!tlsCertPath) {
            return {
                problem: 'No HTTPS certificate is set up yet.',
            };
        }
        return {
            tlsOptions: await loadTlsOptions(tlsCertPath),
        };
    } catch (error) {
        return {
            problem: extractErrorMessage(error),
        };
    }
}
