import {removeDuplicates} from '@augment-vir/common';
import {hasErrorCode} from 'agent-storm-util';
import {readFile} from 'node:fs/promises';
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

/** The profiles in the AWS config and credentials files, read from where the AWS SDK reads them. */
export async function readAwsProfiles() {
    return parseAwsProfiles({
        config: await readOptionalFile(
            process.env.AWS_CONFIG_FILE || join(homedir(), '.aws', 'config'),
        ),
        credentials: await readOptionalFile(
            process.env.AWS_SHARED_CREDENTIALS_FILE || join(homedir(), '.aws', 'credentials'),
        ),
    });
}
