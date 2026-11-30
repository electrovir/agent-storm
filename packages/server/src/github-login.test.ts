import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {findGhDeviceCode} from './github-login.js';

/**
 * What gh 2.78.0 printed to stderr for `gh auth login --hostname github.com --web` without a
 * terminal.
 */
const ghLoginOutput = [
    '',
    '! First copy your one-time code: DBED-8D5A',
    'Open this URL to continue in your web browser: https://github.com/login/device',
    '',
].join('\n');

describe(findGhDeviceCode.name, () => {
    it('reads the code and page gh prints', () => {
        assert.deepEquals(findGhDeviceCode(ghLoginOutput), {
            userCode: 'DBED-8D5A',
            verificationUrl: 'https://github.com/login/device',
        });
    });
    it('waits for the end of a line cut off mid-chunk', () => {
        assert.isUndefined(findGhDeviceCode(ghLoginOutput.trimEnd()));
    });
});
