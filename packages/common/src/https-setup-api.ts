import {defineApi, defineEndpoint, HttpMethod, HttpStatus} from '@rest-vir/api';
import {defineShape, enumShape} from 'object-shape-tester';
import {RootTrust} from './enums.js';

/**
 * Where setting up HTTPS stands. Until the server has a certificate it can serve the app with, it
 * serves only these routes, over http, to this computer.
 */
export const httpsSetupStatusShape = defineShape({
    /** Why the server can't serve the app over HTTPS yet. */
    certificateProblem: '',
    isCertVirInstalled: false,
    rootCertificatePath: '',
    /** Empty until the root certificate exists. */
    rootCertificatePem: '',
    rootTrust: enumShape(RootTrust),
    /** Trusts the root certificate. Needs administrator access, so the user runs it. */
    trustCommand: '',
    leafCertificatePath: '',
    hasLeafCertificate: false,
    /** The hosts the leaf certificate covers. */
    leafHosts: [
        '',
    ],
    /** The hosts this computer is likely reached at, for a new leaf certificate. */
    suggestedHosts: [
        '',
    ],
    /** Why the requested step failed. Empty when it succeeded. */
    errorMessage: '',
});

export type HttpsSetupStatus = typeof httpsSetupStatusShape.runtimeType;

const httpsSetupStatusResponses = {
    [HttpStatus.Ok]: {
        responseData: httpsSetupStatusShape,
    },
};

export const httpsSetupEndpoint = defineEndpoint({
    path: '/https-setup',
    requests: {
        [HttpMethod.Get]: {
            responses: httpsSetupStatusResponses,
        },
    },
});

/** Installs cert-vir globally, so the user can run its trust command. */
export const httpsSetupCertVirEndpoint = defineEndpoint({
    path: '/https-setup/cert-vir',
    requests: {
        [HttpMethod.Post]: {
            responses: httpsSetupStatusResponses,
        },
    },
});

/** Creates the root certificate, with its key encrypted by `password`. Never replaces one. */
export const httpsSetupRootEndpoint = defineEndpoint({
    path: '/https-setup/root',
    requests: {
        [HttpMethod.Post]: {
            requestData: defineShape({
                password: '',
            }),
            responses: httpsSetupStatusResponses,
        },
    },
});

/** Creates or renews the leaf certificate, signed by the root certificate. */
export const httpsSetupLeafEndpoint = defineEndpoint({
    path: '/https-setup/leaf',
    requests: {
        [HttpMethod.Post]: {
            requestData: defineShape({
                /** The root certificate key's password. */
                password: '',
                /** Host names and IP addresses. */
                hosts: [
                    '',
                ],
            }),
            responses: httpsSetupStatusResponses,
        },
    },
});

/**
 * Points the `tlsCertPath` setting at the leaf certificate, then restarts the server on HTTPS once
 * the response is sent.
 */
export const httpsSetupFinishEndpoint = defineEndpoint({
    path: '/https-setup/finish',
    requests: {
        [HttpMethod.Post]: {
            responses: httpsSetupStatusResponses,
        },
    },
});

/** What the server serves while it has no usable HTTPS certificate, in place of the app. */
export const httpsSetupApi = defineApi({
    apiName: 'https-setup',
    endpoints: [
        httpsSetupEndpoint,
        httpsSetupCertVirEndpoint,
        httpsSetupRootEndpoint,
        httpsSetupLeafEndpoint,
        httpsSetupFinishEndpoint,
    ],
    webSockets: [],
});
