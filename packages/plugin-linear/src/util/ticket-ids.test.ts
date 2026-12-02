import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {findTicketIds, parseTicketId} from './ticket-ids.js';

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
