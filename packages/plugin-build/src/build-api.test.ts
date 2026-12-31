import {UserRole} from '@agent-storm/common';
import {AuthMethodColor} from '@agent-storm/plugin-usage/src/usage-api.js';
import {assert} from '@augment-vir/assert';
import {getObjectTypedEntries} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {buildApi, type CustomProvider, selectVisibleCustomProviders} from './build-api.js';

/**
 * The thread-id request fields the server's call wrapper checks for visibility, plus the paging
 * cursor, which only orders a list.
 */
const knownThreadIdKeys = [
    'threadId',
    'sidebarThreadId',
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

describe(selectVisibleCustomProviders.name, () => {
    const customProvider: CustomProvider = {
        id: 'together',
        name: 'Together AI',
        baseUrl: 'https://api.example.com/v1?key=fake-key',
        modelIds: [
            'example-model',
        ],
        extraBodyJson: '{"project": "fake-project"}',
        logoDataUrl: undefined,
        color: AuthMethodColor.Teal,
    };

    it('gives an account that is not an admin only the summary fields', () => {
        assert.deepEquals(
            selectVisibleCustomProviders({
                customProviders: [
                    customProvider,
                ],
                user: {
                    role: UserRole.Restricted,
                },
            }),
            [
                {
                    id: 'together',
                    name: 'Together AI',
                    modelIds: [
                        'example-model',
                    ],
                    logoDataUrl: undefined,
                    color: AuthMethodColor.Teal,
                },
            ],
        );
    });
    it('gives admins and the server itself each custom provider whole', () => {
        assert.deepEquals(
            [
                {
                    role: UserRole.Admin,
                },
                undefined,
            ].map((user) => {
                return selectVisibleCustomProviders({
                    customProviders: [
                        customProvider,
                    ],
                    user,
                });
            }),
            [
                [
                    customProvider,
                ],
                [
                    customProvider,
                ],
            ],
        );
    });
});
