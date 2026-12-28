import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {indexFirstById} from './index-first-by-id.js';

describe(indexFirstById.name, () => {
    it('keeps the first item of a repeated id', () => {
        assert.deepEquals(
            [
                ...indexFirstById([
                    {
                        id: 'a',
                        name: 'first',
                    },
                    {
                        id: 'b',
                        name: 'other',
                    },
                    {
                        id: 'a',
                        name: 'second',
                    },
                ]),
            ],
            [
                [
                    'a',
                    {
                        id: 'a',
                        name: 'first',
                    },
                ],
                [
                    'b',
                    {
                        id: 'b',
                        name: 'other',
                    },
                ],
            ],
        );
    });
});
