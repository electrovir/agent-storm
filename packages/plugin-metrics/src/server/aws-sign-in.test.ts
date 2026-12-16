import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {parseAwsApproval} from './aws-sign-in.js';

const fakeOutput = [
    'Browser will not be automatically opened.',
    'Please visit the following URL:',
    '',
    'https://device.sso.example.com/',
    '',
    'Then enter the code:',
    '',
    'TEST-CODE',
    'Alternatively, you may visit the following URL which will autofill the code upon loading:',
    'https://device.sso.example.com/?user_code=TEST-CODE',
].join('\n');

describe(parseAwsApproval.name, () => {
    it('reads the code and the autofill page', () => {
        assert.deepEquals(parseAwsApproval(fakeOutput), {
            url: 'https://device.sso.example.com/?user_code=TEST-CODE',
            code: 'TEST-CODE',
        });
    });

    it('waits for output split across chunks to finish', () => {
        const splitIndex = fakeOutput.indexOf('https://device.sso.example.com/?');

        assert.isUndefined(parseAwsApproval(fakeOutput.slice(0, splitIndex)));
        assert.isDefined(
            parseAwsApproval(fakeOutput.slice(0, splitIndex) + fakeOutput.slice(splitIndex)),
        );
    });

    it('returns nothing when the autofill page is missing', () => {
        assert.isUndefined(parseAwsApproval('Then enter the code:\n\nTEST-CODE\n'));
    });
});
