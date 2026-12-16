import {assert} from '@augment-vir/assert';
import {PromiseTimeoutError} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {AwsSignInError, toAwsSignInError, toCredentialLookupError} from './cloudwatch.js';

describe(toAwsSignInError.name, () => {
    it('turns an expired-credential error into an AwsSignInError', () => {
        const expired = new Error('The security token is expired.');
        expired.name = 'ExpiredTokenException';

        const result = toAwsSignInError({
            error: expired,
            profile: 'fake-profile',
        });

        assert.instanceOf(result, AwsSignInError);
        assert.strictEquals((result as AwsSignInError).profile, 'fake-profile');
    });

    it('passes other errors through', () => {
        const other = new Error('Throttled.');

        assert.strictEquals(
            toAwsSignInError({
                error: other,
                profile: 'fake-profile',
            }),
            other,
        );
    });
});

describe(toCredentialLookupError.name, () => {
    it('asks for a sign-in when the credentials are missing', () => {
        assert.instanceOf(
            toCredentialLookupError({
                error: new Error(
                    'Token is expired. To refresh this SSO session run aws sso login.',
                ),
                profile: 'fake-profile',
            }),
            AwsSignInError,
        );
    });

    it('reports an unreachable AWS as a plain error', () => {
        const result = toCredentialLookupError({
            error: new Error('Error: getaddrinfo ENOTFOUND portal.sso.us-east-1.amazonaws.com'),
            profile: 'fake-profile',
        });

        assert.isFalse(result instanceof AwsSignInError);
    });

    it('reports a timed out lookup as a plain error', () => {
        const result = toCredentialLookupError({
            error: new PromiseTimeoutError({
                seconds: 15,
            }),
            profile: 'fake-profile',
        });

        assert.isFalse(result instanceof AwsSignInError);
    });
});
