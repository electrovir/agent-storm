import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {findAntigravitySignInUrl} from './antigravity-plan-login.js';

describe(findAntigravitySignInUrl.name, () => {
    it('returns a link followed by whitespace', () => {
        assert.strictEquals(
            findAntigravitySignInUrl('Open https://accounts.google.com/o/oauth2?x=1 to sign in'),
            'https://accounts.google.com/o/oauth2?x=1',
        );
    });

    it('ignores a link cut off at the end of the chunk', () => {
        assert.isUndefined(findAntigravitySignInUrl('Open https://accounts.google.com/o/oau'));
    });
});
