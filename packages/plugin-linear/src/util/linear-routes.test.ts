import {assert} from '@augment-vir/assert';
import {getEnumValues} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {LinearListKind, type LinearWorkspace} from '../linear-api.js';
import {findListName, parseListSegment, toListSegment} from './linear-routes.js';

describe(parseListSegment.name, () => {
    it('round trips every list kind', () => {
        getEnumValues(LinearListKind).forEach((kind) => {
            [
                '',
                'some_id_with_underscores',
            ].forEach((id) => {
                const source = {
                    kind,
                    id,
                };
                assert.deepEquals(parseListSegment(toListSegment(source)), source);
            });
        });
    });

    it('returns undefined for the inbox, nothing, and garbage', () => {
        assert.deepEquals(
            [
                undefined,
                'inbox',
                'garbage_id',
            ].map((segment) => parseListSegment(segment)),
            [
                undefined,
                undefined,
                undefined,
            ],
        );
    });
});

describe(findListName.name, () => {
    const workspace = {
        views: [
            {
                id: 'view-1',
                name: 'A view',
            },
        ],
        teams: [
            {
                id: 'team-1',
                name: 'A team',
                projects: [
                    {
                        id: 'project-1',
                        name: 'A project',
                    },
                ],
            },
        ],
    } satisfies unknown as LinearWorkspace;

    it('finds a name per list kind', () => {
        assert.deepEquals(
            [
                {
                    kind: LinearListKind.View,
                    id: 'view-1',
                },
                {
                    kind: LinearListKind.Team,
                    id: 'team-1',
                },
                {
                    kind: LinearListKind.Project,
                    id: 'project-1',
                },
                {
                    kind: LinearListKind.MyIssues,
                    id: '',
                },
                {
                    kind: LinearListKind.View,
                    id: 'missing',
                },
            ].map((source) => {
                return findListName({
                    source,
                    workspace,
                });
            }),
            [
                'A view',
                'A team',
                'A project',
                'My issues',
                undefined,
            ],
        );
    });

    it('is undefined before the workspace loads', () => {
        assert.isUndefined(
            findListName({
                source: {
                    kind: LinearListKind.Team,
                    id: 'team-1',
                },
                workspace: undefined,
            }),
        );
    });
});
