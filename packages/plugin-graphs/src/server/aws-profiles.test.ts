import {assert, assertWrap} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {convertDuration} from 'date-vir';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
    isAwsCredentialRetryPaused,
    parseAwsProfiles,
    readAwsCredentialRevision,
} from './aws-profiles.js';

describe(parseAwsProfiles.name, () => {
    it('reads profiles from both files and skips non-profile config sections', () => {
        assert.deepEquals(
            parseAwsProfiles({
                config: [
                    '[default]',
                    'region = us-east-1',
                    '[profile staging-readonly]',
                    'sso_session = work',
                    '[sso-session work]',
                    'sso_region = us-east-1',
                    '[services local]',
                ].join('\n'),
                credentials: [
                    '[default]',
                    'aws_access_key_id = fake',
                    '[legacy]',
                ].join('\n'),
            }),
            [
                'default',
                'legacy',
                'staging-readonly',
            ],
        );
    });

    it('reads nothing from empty files', () => {
        assert.deepEquals(
            parseAwsProfiles({
                config: '',
                credentials: '',
            }),
            [],
        );
    });
});

describe(readAwsCredentialRevision.name, () => {
    it('changes when a session file appears, is overwritten, or is removed', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'aws-revision-'));
        const paths = {
            configPath: join(directory, 'config'),
            credentialsPath: join(directory, 'credentials'),
            ssoCacheDir: join(directory, 'cache'),
        };
        try {
            const empty = assertWrap.isDefined(await readAwsCredentialRevision(paths));

            await mkdir(paths.ssoCacheDir);
            const tokenPath = join(paths.ssoCacheDir, 'fixture.json');
            await writeFile(tokenPath, 'expired fixture');
            const expired = assertWrap.isDefined(await readAwsCredentialRevision(paths));
            assert.notStrictEquals(expired, empty);
            assert.strictEquals(await readAwsCredentialRevision(paths), expired);

            await writeFile(tokenPath, 'renewed fixture with a different size');
            const renewed = assertWrap.isDefined(await readAwsCredentialRevision(paths));
            assert.notStrictEquals(renewed, expired);

            await rm(tokenPath);
            assert.strictEquals(await readAwsCredentialRevision(paths), empty);

            await writeFile(paths.configPath, '[profile fixture]');
            assert.notStrictEquals(await readAwsCredentialRevision(paths), empty);
            assert.isUndefined(
                await readAwsCredentialRevision({
                    ...paths,
                    ssoCacheDir: paths.configPath,
                }),
            );
        } finally {
            await rm(directory, {
                recursive: true,
                force: true,
            });
        }
    });
});

describe(isAwsCredentialRetryPaused.name, () => {
    it('waits only while the credentials are unchanged and the last check is recent', () => {
        const lastCheck = {
            credentialRevision: 'revision-1',
            checkedAt: 1000,
        };
        assert.deepEquals(
            [
                {
                    ...lastCheck,
                    checkedAt: 2000,
                },
                {
                    credentialRevision: 'revision-2',
                    checkedAt: 2000,
                },
                {
                    ...lastCheck,
                    checkedAt:
                        2000 +
                        convertDuration(
                            {
                                days: 1,
                            },
                            {
                                milliseconds: true,
                            },
                        ).milliseconds,
                },
                {
                    credentialRevision: undefined,
                    checkedAt: 2000,
                },
            ].map((currentCheck) => {
                return isAwsCredentialRetryPaused({
                    lastCheck,
                    currentCheck,
                });
            }),
            [
                true,
                false,
                false,
                false,
            ],
        );
    });
});
