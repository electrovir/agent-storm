import {defaultPorts, PortEnvVar, readEnvPort} from 'agent-storm';
import {readTlsOptions} from '../tls-options.js';

/**
 * Where the browser reaches agent-storm: the port the launcher owns, and its scheme. Without a
 * usable certificate, that's http, for the HTTPS setup only.
 */
export async function readPublicAddress() {
    const port = readEnvPort(PortEnvVar.Backend) ?? defaultPorts[PortEnvVar.Backend];
    const {tlsOptions, problem} = await readTlsOptions();
    return {
        port,
        tlsOptions,
        problem,
        origin: `${tlsOptions ? 'https' : 'http'}://localhost:${port}`,
    };
}
