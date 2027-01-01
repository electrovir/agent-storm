import {extractExtension, removeDuplicates} from '@augment-vir/common';
import {hasErrorCode, normalizePath} from 'agent-storm-util';
import {type AnyDuration} from 'date-vir';
import {readdir, readFile, stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';

function readSectionNames(iniContents: string) {
    return [
        ...iniContents.matchAll(
            /^[\t\v\f \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]*\[([^\]]*)\]/gm,
        ),
    ].flatMap((match) => match[1]?.trim() || []);
}

/**
 * The profile names in AWS config and credentials file contents, sorted. The config file names a
 * profile `[profile name]`, except `[default]`, and its other sections (such as `[sso-session
 * name]`) aren't profiles. Every section of the credentials file is a profile.
 */
export function parseAwsProfiles({
    config,
    credentials,
}: Readonly<{
    config: string;
    credentials: string;
}>) {
    return removeDuplicates([
        ...readSectionNames(config).flatMap((name) => {
            if (name === 'default') {
                return [
                    name,
                ];
            }
            const profileName = /^profile\s+(\S.*)$/.exec(name)?.[1];
            return profileName
                ? [
                      profileName,
                  ]
                : [];
        }),
        ...readSectionNames(credentials),
    ]).toSorted();
}

async function readOptionalFile(path: string) {
    try {
        return await readFile(path, 'utf8');
    } catch (error) {
        if (hasErrorCode(error, 'ENOENT')) {
            return '';
        }
        throw error;
    }
}

function findAwsCredentialPaths() {
    const awsDir = join(process.env.HOME || homedir(), '.aws');
    return {
        configPath: normalizePath(process.env.AWS_CONFIG_FILE || join(awsDir, 'config')),
        credentialsPath: normalizePath(
            process.env.AWS_SHARED_CREDENTIALS_FILE || join(awsDir, 'credentials'),
        ),
        ssoCacheDir: join(awsDir, 'sso', 'cache'),
    };
}

/** The profiles in the AWS config and credentials files, read from where the AWS SDK reads them. */
export async function readAwsProfiles() {
    const {configPath, credentialsPath} = findAwsCredentialPaths();
    return parseAwsProfiles({
        config: await readOptionalFile(configPath),
        credentials: await readOptionalFile(credentialsPath),
    });
}

export async function readAwsCredentialRevision(
    {
        configPath,
        credentialsPath,
        ssoCacheDir,
    }: Readonly<ReturnType<typeof findAwsCredentialPaths>> = findAwsCredentialPaths(),
) {
    try {
        const cacheNames = await readdir(ssoCacheDir).catch((error: unknown) => {
            if (!hasErrorCode(error, 'ENOENT')) {
                throw error;
            }
            return [];
        });
        const paths = [
            configPath,
            credentialsPath,
            ...cacheNames
                .filter((name) => extractExtension(name).extension === '.json')
                .toSorted()
                .map((name) => join(ssoCacheDir, name)),
        ];
        /** The SDK can overwrite a token in place, which leaves the directory timestamp unchanged. */
        return JSON.stringify(
            await Promise.all(
                paths.map(async (path) => {
                    const file = await stat(path).catch((error: unknown) => {
                        if (!hasErrorCode(error, 'ENOENT')) {
                            throw error;
                        }
                    });
                    return [
                        path,
                        file?.ino,
                        file?.size,
                        file?.mtimeMs,
                        file?.ctimeMs,
                    ];
                }),
            ),
        );
    } catch {
        return undefined;
    }
}

const awsCredentialRetryInterval = {
    milliseconds: 60 * 60 * 1000,
} as const satisfies AnyDuration;

export type AwsCredentialCheck = Readonly<{
    credentialRevision: string | undefined;
    checkedAt: number;
}>;

export function isAwsCredentialRetryPaused({
    lastCheck,
    currentCheck,
}: Readonly<{
    lastCheck: AwsCredentialCheck | undefined;
    currentCheck: AwsCredentialCheck;
}>) {
    return (
        !!lastCheck &&
        currentCheck.credentialRevision != undefined &&
        lastCheck.credentialRevision === currentCheck.credentialRevision &&
        currentCheck.checkedAt >= lastCheck.checkedAt &&
        currentCheck.checkedAt - lastCheck.checkedAt < awsCredentialRetryInterval.milliseconds
    );
}
