import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {parseAwsProfiles} from './aws-profiles.js';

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
