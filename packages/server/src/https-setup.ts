// cspell:words certutil addstore

import {RootTrust} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {
    extractErrorMessage,
    getObjectTypedValues,
    removeDuplicates,
    shellQuote,
} from '@augment-vir/common';
import {currentOperatingSystem, OperatingSystem} from '@augment-vir/node';
import {runCommand} from 'agent-storm-util';
import {
    CertVirCommand,
    getLeafCertificatePaths,
    getRootCertificatePaths,
    listCertificates,
    runCertVir,
} from 'cert-vir';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {isIP} from 'node:net';
import {hostname, networkInterfaces} from 'node:os';
import {updateSettings} from './settings.js';
import {loadTlsOptions, readTlsOptions} from './tls-options.js';

/** The leaf certificate's file name, without its extension, in cert-vir's certificates folder. */
const leafCertificateFileName = 'agent-storm';

const rootCertificatePath = getRootCertificatePaths({
    rootCertificationEncryptionPassword: '',
}).rootCrtFilePath;

const leafCertificatePath = getLeafCertificatePaths({
    certificateFileName: leafCertificateFileName,
}).leafCrtFilePath;

const certVirLookupCommands: Readonly<Record<OperatingSystem, string>> = {
    [OperatingSystem.Mac]: 'which',
    [OperatingSystem.Linux]: 'which',
    [OperatingSystem.Windows]: 'where',
};

const trustCommands: Readonly<Record<OperatingSystem, string>> = {
    [OperatingSystem.Mac]: `sudo cert-vir trust --root-certificate-path ${shellQuote(rootCertificatePath)}`,
    /** Cert-vir can't trust a certificate on Linux yet. This is for Debian and Ubuntu. */
    [OperatingSystem.Linux]: `sudo cp ${shellQuote(rootCertificatePath)} /usr/local/share/ca-certificates/cert-vir-root.crt && sudo update-ca-certificates`,
    /** Cert-vir can't trust a certificate on Windows yet. Run from an administrator prompt. */
    [OperatingSystem.Windows]: `certutil -addstore -f Root "${rootCertificatePath}"`,
};

const rootTrustReaders: Readonly<Record<OperatingSystem, () => Promise<RootTrust>>> = {
    async [OperatingSystem.Mac]() {
        try {
            /** Exits nonzero when no keychain trusts the certificate. */
            await runCommand(
                'security',
                [
                    'verify-cert',
                    '-c',
                    rootCertificatePath,
                ],
                {
                    timeout: {
                        seconds: 10,
                    },
                },
            );
            return RootTrust.Trusted;
        } catch {
            return RootTrust.Untrusted;
        }
    },
    async [OperatingSystem.Linux]() {
        return await Promise.resolve(RootTrust.Unknown);
    },
    async [OperatingSystem.Windows]() {
        return await Promise.resolve(RootTrust.Unknown);
    },
};

async function isCertVirInstalled() {
    try {
        await runCommand(certVirLookupCommands[currentOperatingSystem], ['cert-vir'], {
            timeout: {
                seconds: 10,
            },
        });
        return true;
    } catch {
        return false;
    }
}

/**
 * Every IPv4 address another device could reach this computer at, such as a LAN or Tailscale
 * address.
 */
function readNetworkAddresses() {
    return getObjectTypedValues(networkInterfaces())
        .flat()
        .filter(check.isDefined)
        .filter((address) => address.family === 'IPv4' && !address.internal)
        .map((address) => address.address);
}

/** A host name or IP address, with an IPv6 address's brackets removed. Throws for anything else. */
function parseHost(rawHost: string) {
    const host = rawHost.trim().replace(/^\[(.*)\]$/, '$1');
    /** Hosts go into an OpenSSL config file, where anything else could add lines to it. */
    if (
        !isIP(host) &&
        !/^(?=.{1,253}$)[a-z\d]([a-z\d-]{0,61}[a-z\d])?(\.[a-z\d]([a-z\d-]{0,61}[a-z\d])?)*$/i.test(
            host,
        )
    ) {
        throw new Error(`"${rawHost}" isn't a host name or IP address.`);
    }
    return host;
}

/** Where setting up HTTPS stands. */
export async function readHttpsSetupStatus(errorMessage = '') {
    const [
        {problem},
        certVirInstalled,
        rootCertificatePem,
        {leafCertificates},
    ] = await Promise.all([
        readTlsOptions(),
        isCertVirInstalled(),
        readFile(rootCertificatePath, 'utf8').catch(() => ''),
        listCertificates({}),
    ]);
    const leafCertificate = leafCertificates.find((certificate) => {
        return certificate.certificateFileName === leafCertificateFileName;
    });
    const leafHosts = leafCertificate
        ? [
              ...leafCertificate.domainNames,
              ...leafCertificate.ipAddresses,
          ]
        : [];
    return {
        certificateProblem: problem || '',
        isCertVirInstalled: certVirInstalled,
        rootCertificatePath,
        rootCertificatePem,
        rootTrust: rootCertificatePem
            ? await rootTrustReaders[currentOperatingSystem]()
            : RootTrust.Untrusted,
        trustCommand: trustCommands[currentOperatingSystem],
        leafCertificatePath,
        hasLeafCertificate: !!leafCertificate,
        leafHosts,
        suggestedHosts: removeDuplicates([
            ...leafHosts,
            'localhost',
            '127.0.0.1',
            hostname(),
            ...readNetworkAddresses(),
        ]),
        errorMessage,
    };
}

/** Runs one setup step, then reads the status again, with the step's failure in it. */
export async function runHttpsSetupStep(step: () => Promise<unknown>) {
    try {
        await step();
        return await readHttpsSetupStatus();
    } catch (error) {
        return await readHttpsSetupStatus(extractErrorMessage(error));
    }
}

/**
 * Installs the exact cert-vir version this server bundles, because the trust command runs it as
 * root.
 */
export async function installCertVir() {
    const {version} = createRequire(import.meta.url)('cert-vir/package.json') as {
        version: string;
    };
    await runCommand(
        'npm',
        [
            'install',
            '--global',
            '--ignore-scripts',
            `cert-vir@${version}`,
        ],
        {
            timeout: {
                minutes: 5,
            },
        },
    );
}

/** Never replaces a root certificate, which would undo trusting it everywhere it's trusted. */
export async function createRootCertificate(password: string) {
    if (await readFile(rootCertificatePath).catch(() => undefined)) {
        throw new Error(`A root certificate already exists at ${rootCertificatePath}.`);
    } else if (password.length < 12) {
        throw new Error('The password needs at least 12 characters.');
    }
    await runCertVir({
        [CertVirCommand.Root]: {
            rootCertificateCommonName: `cert-vir root (${hostname().replaceAll(/[^\w.-]/g, '')})`,
            rootCertificateOrganizationName: 'cert-vir',
            rootCertificationEncryptionPassword: password,
        },
    });
}

/** Creates the leaf certificate, or renews it, keeping its key. */
export async function createLeafCertificate({
    password,
    hosts,
}: Readonly<{
    password: string;
    hosts: ReadonlyArray<string>;
}>) {
    const parsedHosts = removeDuplicates(hosts.filter((host) => host.trim()).map(parseHost));
    if (!parsedHosts.length) {
        throw new Error('Add at least one host.');
    }
    await runCertVir({
        [CertVirCommand.Leaf]: {
            certificateCommonName: 'Agent Storm',
            certificateFileName: leafCertificateFileName,
            domainNames: parsedHosts.filter((host) => !isIP(host)),
            ipAddresses: parsedHosts.filter((host) => isIP(host)),
            rootCertificationEncryptionPassword: password,
        },
    });
}

/** Points the `tlsCertPath` setting at the leaf certificate, once it's usable. */
export async function useLeafCertificate() {
    await loadTlsOptions(leafCertificatePath);
    const settings = await updateSettings((current) => {
        return {
            ...current,
            tlsCertPath: leafCertificatePath,
        };
    });
    if (!settings) {
        throw new Error('Could not read the settings to save the certificate path.');
    }
}
