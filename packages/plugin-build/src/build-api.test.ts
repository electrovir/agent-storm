import {assert} from '@augment-vir/assert';
import {getObjectTypedEntries} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {buildApi} from './build-api.js';

/**
 * The thread-id request fields the server's call wrapper checks for visibility, plus the paging
 * cursor, which only orders a list.
 */
const knownThreadIdKeys = [
    'threadId',
    'parentThreadId',
    'afterThreadId',
];

describe('buildApi', () => {
    it('names no request field after a thread id that the server does not check', () => {
        const unknownThreadIdKeys = getObjectTypedEntries(buildApi.calls).flatMap(
            ([
                callName,
                {requestShape},
            ]) => {
                return Object.keys(requestShape.$_schema.properties)
                    .filter((key) => /ThreadId$/i.test(key) && !knownThreadIdKeys.includes(key))
                    .map((key) => `${callName}.${key}`);
            },
        );

        assert.deepEquals(unknownThreadIdKeys, []);
    });
});
