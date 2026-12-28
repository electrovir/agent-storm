import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {findOpenLayout} from './dashboard-layout.js';

const halfWidth = {
    width: 12,
    height: 6,
};

describe(findOpenLayout.name, () => {
    it('goes beside the last panel when that space is free', () => {
        assert.deepEquals(
            findOpenLayout({
                layouts: [
                    {
                        x: 0,
                        y: 0,
                        width: 6,
                        height: 6,
                    },
                ],
                ...halfWidth,
            }),
            {
                x: 6,
                y: 0,
                ...halfWidth,
            },
        );
    });
    it('starts a new row when the space beside the last panel is taken or too narrow', () => {
        assert.deepEquals(
            findOpenLayout({
                layouts: [
                    {
                        x: 12,
                        y: 0,
                        width: 12,
                        height: 10,
                    },
                    {
                        x: 0,
                        y: 4,
                        width: 6,
                        height: 2,
                    },
                ],
                ...halfWidth,
            }),
            {
                x: 0,
                y: 10,
                ...halfWidth,
            },
        );
    });
});
