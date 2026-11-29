import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {
    findSetupToken,
    findSetupTokenError,
    findSignInUrl,
    readScreenText,
} from './claude-setup-token.js';

const fakeToken = 'sk-ant-oat01-abcdefghijklmnopqrstuvwxyz0123456789_ABCDEF';
const tokenScreen = [
    '✓ Long-lived authentication token created',
    '',
    'Your OAuth token (valid for 1 year):',
    '',
    fakeToken,
    '',
    "Store this token securely. You won't be able to see it again.",
].join('\r\r\n');

describe(readScreenText.name, () => {
    it('turns cursor moves between words into spaces', () => {
        assert.strictEquals(
            readScreenText('\u001B[38;5;174mYour\u001B[6GOAuth token\u001B[1C(valid\u001B[39m'),
            'Your OAuth token (valid',
        );
    });
});

describe(findSignInUrl.name, () => {
    it('finds the link once it is followed by more output', () => {
        const url =
            'https://claude.com/cai/oauth/authorize?code=true&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback';

        assert.deepEquals(
            [
                findSignInUrl(`Browser didn't open? Use the URL below to sign in\r\r\n${url}`),
                findSignInUrl(
                    `Browser didn't open? Use the URL below to sign in\r\r\n${url}\r\r\n`,
                ),
            ],
            [
                undefined,
                url,
            ],
        );
    });
});

describe(findSetupToken.name, () => {
    it('finds the token only once the line after it has arrived', () => {
        assert.deepEquals(
            [
                findSetupToken(tokenScreen),
                findSetupToken(tokenScreen.slice(0, tokenScreen.indexOf(fakeToken) + 20)),
            ],
            [
                fakeToken,
                undefined,
            ],
        );
    });
});

describe(findSetupTokenError.name, () => {
    it('drops the retry prompt from a rejected code', () => {
        assert.strictEquals(
            findSetupTokenError(
                "Paste code here if prompted > \r\r\n✘ OAuth error: That code wasn't accepted. Sign in again to get a new code. Press Enter to retry\r\r\n",
            ),
            "OAuth error: That code wasn't accepted. Sign in again to get a new code.",
        );
    });
});
