import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createTicketIdMatcher, findTicketIds, parseTicketId} from './ticket-ids.js';

describe(findTicketIds.name, () => {
    it('finds known team ids in branch, folder, and thread names', () => {
        assert.deepEquals(
            findTicketIds({
                names: [
                    'sim/eng-123-fix-login',
                    'eng-123_retry',
                    'Fix OPS-7 and release-2024',
                ],
                teamKeys: [
                    'ENG',
                    'OPS',
                ],
            }),
            [
                'ENG-123',
                'OPS-7',
            ],
        );
    });
    it('skips ids inside longer words', () => {
        assert.deepEquals(
            findTicketIds({
                names: [
                    'beng-12',
                    'eng-12a3',
                ],
                teamKeys: [
                    'ENG',
                ],
            }),
            [],
        );
    });
});

describe(parseTicketId.name, () => {
    it('splits an identifier', () => {
        assert.deepEquals(parseTicketId(' eng-42 '), {
            teamKey: 'ENG',
            number: 42,
        });
    });
    it('rejects text around an identifier', () => {
        assert.isUndefined(parseTicketId('fix eng-42'));
    });
});

describe(createTicketIdMatcher.name, () => {
    it('keeps ticket boundaries and leading zeros when matching a selected id', () => {
        const matchesTicket = createTicketIdMatcher({
            identifier: 'ENG-042',
            teamKeys: [
                'ENG',
            ],
        });
        assert.deepEquals(
            [
                'sim/eng-042_retry',
                'Other issue OPS-3 and eng-042',
                'ENG-42',
                'ENG-0429',
                'otherENG-042',
                'eng-042extra',
                undefined,
            ].map((name) => matchesTicket?.(name)),
            [
                true,
                true,
                false,
                false,
                false,
                false,
                false,
            ],
        );
    });

    it('rejects unknown teams and ids that would not be returned by ticket discovery', () => {
        assert.deepEquals(
            [
                'OPS-7',
                'eng-42',
                ' ENG-42 ',
                'Fix ENG-42',
            ].map((identifier) => {
                return createTicketIdMatcher({
                    identifier,
                    teamKeys: [
                        'ENG',
                    ],
                });
            }),
            [
                undefined,
                undefined,
                undefined,
                undefined,
            ],
        );
    });
});
